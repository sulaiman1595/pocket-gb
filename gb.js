// Pocket GB - a Game Boy (DMG) emulator core: CPU, PPU, timer, APU, MBC1/2/3/5.
'use strict';
(function (root) {
const FZ = 0x80, FN = 0x40, FH = 0x20, FC = 0x10;
const CLOCK = 4194304;

// Base M-cycle counts for unprefixed opcodes (conditional = not taken)
const CYC = [
  1,3,2,2,1,1,2,1,5,2,2,2,1,1,2,1, 1,3,2,2,1,1,2,1,3,2,2,2,1,1,2,1,
  2,3,2,2,1,1,2,1,2,2,2,2,1,1,2,1, 2,3,2,2,3,3,3,1,2,2,2,2,1,1,2,1,
  1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1, 1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1,
  1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1, 2,2,2,2,2,2,1,2,1,1,1,1,1,1,2,1,
  1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1, 1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1,
  1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1, 1,1,1,1,1,1,2,1,1,1,1,1,1,1,2,1,
  2,3,3,4,3,4,2,4,2,4,3,1,3,6,2,4, 2,3,3,1,3,4,2,4,2,4,3,1,3,1,2,4,
  3,3,2,1,1,4,2,4,4,1,4,1,1,1,2,4, 3,3,2,1,1,4,2,4,3,2,4,1,1,1,2,4,
];

const DUTY = [[0,0,0,0,0,0,0,1],[1,0,0,0,0,0,0,1],[1,0,0,0,0,1,1,1],[0,1,1,1,1,1,1,0]];
const NOISE_DIV = [8,16,32,48,64,80,96,112];
const APU_MASK = [0x80,0x3F,0x00,0xFF,0xBF, 0xFF,0x3F,0x00,0xFF,0xBF, 0x7F,0xFF,0x9F,0xFF,0xBF,
                  0xFF,0xFF,0x00,0x00,0xBF, 0x00,0x00,0x70];

function sq() { return { on:false, dac:false, len:0, lenEn:false, duty:0, pos:0, timer:0, freq:0,
  vol:0, envInit:0, envDir:0, envPer:0, envT:0,
  swPer:0, swNeg:0, swShift:0, swT:0, swEn:false, shadow:0 }; }

class APU {
  constructor() {
    this.ch1 = sq(); this.ch2 = sq();
    this.ch3 = { on:false, dac:false, len:0, lenEn:false, freq:0, timer:0, pos:0, volCode:0 };
    this.ch4 = { on:false, dac:false, len:0, lenEn:false, timer:0, lfsr:0x7FFF, vol:0, envInit:0,
                 envDir:0, envPer:0, envT:0, shift:0, wide:0, div:0 };
    this.regs = new Uint8Array(0x17);
    this.wave = new Uint8Array(16);
    this.power = true; this.nr50 = 0x77; this.nr51 = 0xF3;
    this.fs = 0; this.fsStep = 0;
    this.setRate(44100);
    this.bufSize = 16384;
    this.bufL = new Float32Array(this.bufSize); this.bufR = new Float32Array(this.bufSize);
    this.wr = 0; this.rd = 0;
    this.sumL = 0; this.sumR = 0; this.acc = 0;
    this.capL = 0; this.capR = 0;
    this.enabled = true; this.volume = 0.5;
    // post-boot register state
    const init = [0x80,0xBF,0xF3,0xFF,0xBF, 0xFF,0x3F,0x00,0xFF,0xBF, 0x7F,0xFF,0x9F,0xFF,0xBF,
                  0xFF,0xFF,0x00,0x00,0xBF, 0x77,0xF3,0xF1];
    for (let i = 0; i < init.length; i++) this.regs[i] = init[i];
    this.ch1.duty = 2; this.ch1.dac = true; this.ch1.envInit = 0xF; this.ch1.envPer = 3;
  }
  setRate(rate) { this.rate = rate; this.cps = CLOCK / rate; this.hpf = Math.pow(0.999958, this.cps); }
  available() { return (this.wr - this.rd + this.bufSize) % this.bufSize; }
  read(a) {
    if (a >= 0xFF30) return this.wave[a - 0xFF30];
    if (a === 0xFF26) {
      return (this.power ? 0x80 : 0) | 0x70 | (this.ch1.on ? 1 : 0) | (this.ch2.on ? 2 : 0) |
             (this.ch3.on ? 4 : 0) | (this.ch4.on ? 8 : 0);
    }
    const i = a - 0xFF10;
    if (i < 0 || i >= APU_MASK.length) return 0xFF;
    return this.regs[i] | APU_MASK[i];
  }
  write(a, v) {
    if (a >= 0xFF30) { this.wave[a - 0xFF30] = v; return; }
    if (a === 0xFF26) {
      const on = !!(v & 0x80);
      if (!on && this.power) {
        for (let r = 0xFF10; r < 0xFF26; r++) this.write(r, 0);
        this.ch1.on = this.ch2.on = this.ch3.on = this.ch4.on = false;
      }
      if (on && !this.power) this.fsStep = 0;
      this.power = on; return;
    }
    if (!this.power) return;
    const i = a - 0xFF10;
    if (i < 0 || i > 0x16) return;
    this.regs[i] = v;
    const c1 = this.ch1, c2 = this.ch2, c3 = this.ch3, c4 = this.ch4;
    switch (a) {
      case 0xFF10: c1.swPer = (v >> 4) & 7; c1.swNeg = (v >> 3) & 1; c1.swShift = v & 7; break;
      case 0xFF11: c1.duty = v >> 6; c1.len = 64 - (v & 63); break;
      case 0xFF12: this.env(c1, v); break;
      case 0xFF13: c1.freq = (c1.freq & 0x700) | v; break;
      case 0xFF14: c1.freq = (c1.freq & 0xFF) | ((v & 7) << 8); c1.lenEn = !!(v & 0x40);
        if (v & 0x80) this.trigSq(c1, true); break;
      case 0xFF16: c2.duty = v >> 6; c2.len = 64 - (v & 63); break;
      case 0xFF17: this.env(c2, v); break;
      case 0xFF18: c2.freq = (c2.freq & 0x700) | v; break;
      case 0xFF19: c2.freq = (c2.freq & 0xFF) | ((v & 7) << 8); c2.lenEn = !!(v & 0x40);
        if (v & 0x80) this.trigSq(c2, false); break;
      case 0xFF1A: c3.dac = !!(v & 0x80); if (!c3.dac) c3.on = false; break;
      case 0xFF1B: c3.len = 256 - v; break;
      case 0xFF1C: c3.volCode = (v >> 5) & 3; break;
      case 0xFF1D: c3.freq = (c3.freq & 0x700) | v; break;
      case 0xFF1E: c3.freq = (c3.freq & 0xFF) | ((v & 7) << 8); c3.lenEn = !!(v & 0x40);
        if (v & 0x80) { c3.on = c3.dac; if (c3.len === 0) c3.len = 256;
          c3.timer = (2048 - c3.freq) * 2; c3.pos = 0; } break;
      case 0xFF20: c4.len = 64 - (v & 63); break;
      case 0xFF21: this.env(c4, v); break;
      case 0xFF22: c4.shift = v >> 4; c4.wide = (v >> 3) & 1; c4.div = v & 7; break;
      case 0xFF23: c4.lenEn = !!(v & 0x40);
        if (v & 0x80) { c4.on = c4.dac; if (c4.len === 0) c4.len = 64;
          c4.vol = c4.envInit; c4.envT = c4.envPer || 8; c4.lfsr = 0x7FFF;
          c4.timer = NOISE_DIV[c4.div] << c4.shift; } break;
      case 0xFF24: this.nr50 = v; break;
      case 0xFF25: this.nr51 = v; break;
    }
  }
  env(c, v) {
    c.envInit = v >> 4; c.envDir = (v >> 3) & 1; c.envPer = v & 7;
    c.dac = (v & 0xF8) !== 0; if (!c.dac) c.on = false;
  }
  trigSq(c, sweep) {
    c.on = c.dac; if (c.len === 0) c.len = 64;
    c.timer = (2048 - c.freq) * 4; c.vol = c.envInit; c.envT = c.envPer || 8;
    if (sweep) {
      c.shadow = c.freq; c.swT = c.swPer || 8; c.swEn = !!(c.swPer || c.swShift);
      if (c.swShift) this.sweepCalc(c);
    }
  }
  sweepCalc(c) {
    const d = c.shadow >> c.swShift;
    const nf = c.swNeg ? c.shadow - d : c.shadow + d;
    if (nf > 2047) c.on = false;
    return nf;
  }
  clockLen(c) { if (c.lenEn && c.len > 0) { c.len--; if (c.len === 0) c.on = false; } }
  clockEnv(c) {
    if (c.envPer === 0) return;
    if (--c.envT <= 0) {
      c.envT = c.envPer;
      if (c.envDir && c.vol < 15) c.vol++; else if (!c.envDir && c.vol > 0) c.vol--;
    }
  }
  clockFS() {
    const s = this.fsStep;
    if ((s & 1) === 0) { this.clockLen(this.ch1); this.clockLen(this.ch2); this.clockLen(this.ch3); this.clockLen(this.ch4); }
    if (s === 2 || s === 6) {
      const c = this.ch1;
      if (--c.swT <= 0) {
        c.swT = c.swPer || 8;
        if (c.swEn && c.swPer) {
          const nf = this.sweepCalc(c);
          if (nf <= 2047 && c.swShift) {
            c.freq = c.shadow = nf;
            this.regs[3] = nf & 0xFF; this.regs[4] = (this.regs[4] & 0xF8) | (nf >> 8);
            this.sweepCalc(c);
          }
        }
      }
    }
    if (s === 7) { this.clockEnv(this.ch1); this.clockEnv(this.ch2); this.clockEnv(this.ch4); }
    this.fsStep = (s + 1) & 7;
  }
  step(cyc) {
    if (this.power) {
      this.fs += cyc;
      while (this.fs >= 8192) { this.fs -= 8192; this.clockFS(); }
    }
    if (!this.enabled) return;
    const c1 = this.ch1, c2 = this.ch2, c3 = this.ch3, c4 = this.ch4;
    let o1 = 0, o2 = 0, o3 = 0, o4 = 0;
    if (this.power) {
      if (c1.on) { c1.timer -= cyc; const p = (2048 - c1.freq) * 4;
        while (c1.timer <= 0) { c1.timer += p; c1.pos = (c1.pos + 1) & 7; } }
      if (c2.on) { c2.timer -= cyc; const p = (2048 - c2.freq) * 4;
        while (c2.timer <= 0) { c2.timer += p; c2.pos = (c2.pos + 1) & 7; } }
      if (c3.on) { c3.timer -= cyc; const p = (2048 - c3.freq) * 2;
        while (c3.timer <= 0) { c3.timer += p; c3.pos = (c3.pos + 1) & 31; } }
      if (c4.on) { c4.timer -= cyc; const p = NOISE_DIV[c4.div] << c4.shift;
        while (c4.timer <= 0) { c4.timer += p;
          const x = (c4.lfsr ^ (c4.lfsr >> 1)) & 1;
          c4.lfsr = (c4.lfsr >> 1) | (x << 14);
          if (c4.wide) c4.lfsr = (c4.lfsr & ~0x40) | (x << 6); } }
      o1 = c1.dac ? (c1.on ? DUTY[c1.duty][c1.pos] * c1.vol : 0) / 7.5 - 1 : 0;
      o2 = c2.dac ? (c2.on ? DUTY[c2.duty][c2.pos] * c2.vol : 0) / 7.5 - 1 : 0;
      if (c3.dac) {
        let s = 0;
        if (c3.on && c3.volCode) { const b = this.wave[c3.pos >> 1];
          s = ((c3.pos & 1) ? b & 15 : b >> 4) >> (c3.volCode - 1); }
        o3 = s / 7.5 - 1;
      }
      o4 = c4.dac ? (c4.on ? ((~c4.lfsr) & 1) * c4.vol : 0) / 7.5 - 1 : 0;
    }
    const m = this.nr51;
    let l = ((m & 0x10) ? o1 : 0) + ((m & 0x20) ? o2 : 0) + ((m & 0x40) ? o3 : 0) + ((m & 0x80) ? o4 : 0);
    let r = ((m & 1) ? o1 : 0) + ((m & 2) ? o2 : 0) + ((m & 4) ? o3 : 0) + ((m & 8) ? o4 : 0);
    l *= (((this.nr50 >> 4) & 7) + 1) / 8; r *= ((this.nr50 & 7) + 1) / 8;
    this.sumL += l * cyc; this.sumR += r * cyc; this.acc += cyc;
    if (this.acc >= this.cps) {
      const inL = this.sumL / this.acc, inR = this.sumR / this.acc;
      this.sumL = this.sumR = 0; this.acc -= this.cps;
      const outL = inL - this.capL; this.capL = inL - outL * this.hpf;
      const outR = inR - this.capR; this.capR = inR - outR * this.hpf;
      const nx = (this.wr + 1) % this.bufSize;
      if (nx !== this.rd) {
        this.bufL[this.wr] = outL * 0.25 * this.volume; this.bufR[this.wr] = outR * 0.25 * this.volume;
        this.wr = nx;
      }
    }
  }
}

class GB {
  constructor(rom) {
    this.rom = rom;
    this.title = '';
    for (let i = 0x134; i < 0x144 && rom[i]; i++) this.title += String.fromCharCode(rom[i]);
    this.title = this.title.trim() || 'GAME';
    const type = rom[0x147];
    this.mbc = 0;
    if (type >= 1 && type <= 3) this.mbc = 1;
    else if (type === 5 || type === 6) this.mbc = 2;
    else if (type >= 0x0F && type <= 0x13) this.mbc = 3;
    else if (type >= 0x19 && type <= 0x1E) this.mbc = 5;
    this.battery = [3, 6, 9, 0x0D, 0x0F, 0x10, 0x13, 0x1B, 0x1E].includes(type);
    const ramSizes = [0, 2048, 8192, 32768, 131072, 65536];
    let ramSize = ramSizes[rom[0x149]] || 0;
    if (this.mbc === 2) ramSize = 512;
    this.ram = new Uint8Array(Math.max(ramSize, 1));
    this.hasRam = ramSize > 0;
    this.romBanks = Math.max(2, rom.length >> 14);
    this.vram = new Uint8Array(0x2000); this.wram = new Uint8Array(0x2000);
    this.oam = new Uint8Array(0xA0); this.hram = new Uint8Array(0x7F);
    this.fb = new Uint8Array(160 * 144); this.lineBg = new Uint8Array(160);
    this.sprSel = new Int16Array(10);
    this.apu = new APU();
    this.ramDirty = false;
    this.reset();
  }
  reset() {
    this.a = 0x01; this.f = 0xB0; this.b = 0x00; this.c = 0x13; this.d = 0x00; this.e = 0xD8;
    this.h = 0x01; this.l = 0x4D; this.sp = 0xFFFE; this.pc = 0x0100;
    this.ime = false; this.eiPending = false; this.halted = false;
    this.ie = 0; this.if_ = 0xE1;
    this.romBank = 1; this.ramBank = 0; this.ramEn = false; this.mbcMode = 0; this.bankHi = 0;
    this.romOff = 0x4000; this.ramOff = 0; this.rtcSel = false;
    this.div = 0xABCC; this.tima = 0; this.tma = 0; this.tac = 0xF8; this.timaAcc = 0;
    this.joySel = 0x30; this.keys = 0; // bits: 0 right,1 left,2 up,3 down,4 A,5 B,6 select,7 start
    this.sb = 0; this.sc = 0x7E; this.serialT = 0;
    this.lcdc = 0x91; this.stat = 0x85; this.scy = 0; this.scx = 0; this.ly = 0; this.lyc = 0;
    this.bgp = 0xFC; this.obp0 = 0xFF; this.obp1 = 0xFF; this.wy = 0; this.wx = 0; this.dma = 0xFF;
    this.mode = 2; this.dot = 0; this.winLine = 0; this.statLine = false; this.frameDone = false;
    this.vram.fill(0); this.wram.fill(0); this.oam.fill(0); this.hram.fill(0);
  }

  // ---------- memory ----------
  read(a) {
    if (a < 0x4000) return this.rom[a];
    if (a < 0x8000) return this.rom[this.romOff + a - 0x4000];
    if (a < 0xA000) return this.vram[a - 0x8000];
    if (a < 0xC000) {
      if (!this.ramEn) return 0xFF;
      if (this.mbc === 3 && this.rtcSel) return 0;
      if (this.mbc === 2) return this.ram[(a - 0xA000) & 0x1FF] | 0xF0;
      if (!this.hasRam) return 0xFF;
      return this.ram[(this.ramOff + a - 0xA000) % this.ram.length];
    }
    if (a < 0xE000) return this.wram[a - 0xC000];
    if (a < 0xFE00) return this.wram[a - 0xE000];
    if (a < 0xFEA0) return this.oam[a - 0xFE00];
    if (a < 0xFF00) return 0xFF;
    if (a < 0xFF80) return this.readIO(a);
    if (a < 0xFFFF) return this.hram[a - 0xFF80];
    return this.ie;
  }
  write(a, v) {
    if (a < 0x8000) { this.mbcWrite(a, v); return; }
    if (a < 0xA000) { this.vram[a - 0x8000] = v; return; }
    if (a < 0xC000) {
      if (!this.ramEn) return;
      if (this.mbc === 3 && this.rtcSel) return;
      if (this.mbc === 2) { this.ram[(a - 0xA000) & 0x1FF] = v & 0x0F; this.ramDirty = true; return; }
      if (!this.hasRam) return;
      this.ram[(this.ramOff + a - 0xA000) % this.ram.length] = v; this.ramDirty = true; return;
    }
    if (a < 0xE000) { this.wram[a - 0xC000] = v; return; }
    if (a < 0xFE00) { this.wram[a - 0xE000] = v; return; }
    if (a < 0xFEA0) { this.oam[a - 0xFE00] = v; return; }
    if (a < 0xFF00) return;
    if (a < 0xFF80) { this.writeIO(a, v); return; }
    if (a < 0xFFFF) { this.hram[a - 0xFF80] = v; return; }
    this.ie = v;
  }
  mbcWrite(a, v) {
    const m = this.mbc;
    if (m === 0) return;
    if (m === 2) {
      if (a < 0x4000) {
        if (a & 0x100) { this.romBank = (v & 0x0F) || 1; } else this.ramEn = (v & 0x0F) === 0x0A;
      }
    } else if (a < 0x2000) {
      this.ramEn = (v & 0x0F) === 0x0A;
    } else if (a < 0x4000) {
      if (m === 1) { this.romBank = (v & 0x1F) || 1; }
      else if (m === 3) { this.romBank = (v & 0x7F) || 1; }
      else if (m === 5) {
        if (a < 0x3000) this.romBank = (this.romBank & 0x100) | v;
        else this.romBank = (this.romBank & 0xFF) | ((v & 1) << 8);
      }
    } else if (a < 0x6000) {
      if (m === 1) this.bankHi = v & 3;
      else if (m === 3) { if (v <= 3) { this.ramBank = v; this.rtcSel = false; } else if (v >= 8 && v <= 0x0C) this.rtcSel = true; }
      else if (m === 5) this.ramBank = v & 0x0F;
    } else {
      if (m === 1) this.mbcMode = v & 1;
    }
    let rb = this.romBank, ramb = this.ramBank;
    if (m === 1) { rb = (this.bankHi << 5) | this.romBank; ramb = this.mbcMode ? this.bankHi : 0; }
    this.romOff = (rb % this.romBanks) * 0x4000;
    this.ramOff = ramb * 0x2000;
  }
  readIO(a) {
    switch (a) {
      case 0xFF00: {
        let v = 0xC0 | this.joySel | 0x0F;
        if (!(this.joySel & 0x10)) v &= ~(this.keys & 0x0F);
        if (!(this.joySel & 0x20)) v &= ~((this.keys >> 4) & 0x0F);
        return v;
      }
      case 0xFF01: return this.sb;
      case 0xFF02: return this.sc | 0x7E;
      case 0xFF04: return (this.div >> 8) & 0xFF;
      case 0xFF05: return this.tima;
      case 0xFF06: return this.tma;
      case 0xFF07: return this.tac | 0xF8;
      case 0xFF0F: return this.if_ | 0xE0;
      case 0xFF40: return this.lcdc;
      case 0xFF41: return 0x80 | (this.stat & 0x78) | (this.ly === this.lyc ? 4 : 0) | ((this.lcdc & 0x80) ? this.mode : 0);
      case 0xFF42: return this.scy;
      case 0xFF43: return this.scx;
      case 0xFF44: return this.ly;
      case 0xFF45: return this.lyc;
      case 0xFF46: return this.dma;
      case 0xFF47: return this.bgp;
      case 0xFF48: return this.obp0;
      case 0xFF49: return this.obp1;
      case 0xFF4A: return this.wy;
      case 0xFF4B: return this.wx;
    }
    if (a >= 0xFF10 && a < 0xFF40) return this.apu.read(a);
    return 0xFF;
  }
  writeIO(a, v) {
    switch (a) {
      case 0xFF00: this.joySel = v & 0x30; return;
      case 0xFF01: this.sb = v; return;
      case 0xFF02: this.sc = v; if ((v & 0x81) === 0x81) this.serialT = 4096; return;
      case 0xFF04: this.div = 0; return;
      case 0xFF05: this.tima = v; return;
      case 0xFF06: this.tma = v; return;
      case 0xFF07: this.tac = v & 7; return;
      case 0xFF0F: this.if_ = v & 0x1F; return;
      case 0xFF40: {
        const was = this.lcdc & 0x80;
        this.lcdc = v;
        if (was && !(v & 0x80)) { this.ly = 0; this.dot = 0; this.mode = 0; this.statLine = false; }
        else if (!was && (v & 0x80)) { this.ly = 0; this.dot = 0; this.mode = 2; this.winLine = 0; this.updateStat(); }
        return;
      }
      case 0xFF41: this.stat = (this.stat & 7) | (v & 0x78); this.updateStat(); return;
      case 0xFF42: this.scy = v; return;
      case 0xFF43: this.scx = v; return;
      case 0xFF44: return;
      case 0xFF45: this.lyc = v; this.updateStat(); return;
      case 0xFF46: {
        this.dma = v; const src = v << 8;
        for (let i = 0; i < 0xA0; i++) this.oam[i] = this.read(src + i);
        return;
      }
      case 0xFF47: this.bgp = v; return;
      case 0xFF48: this.obp0 = v; return;
      case 0xFF49: this.obp1 = v; return;
      case 0xFF4A: this.wy = v; return;
      case 0xFF4B: this.wx = v; return;
    }
    if (a >= 0xFF10 && a < 0xFF40) this.apu.write(a, v);
  }

  // ---------- PPU ----------
  updateStat() {
    if (!(this.lcdc & 0x80)) { this.statLine = false; return; }
    const s = this.stat, m = this.mode;
    const line = ((s & 0x40) && this.ly === this.lyc) || ((s & 0x08) && m === 0) ||
                 ((s & 0x20) && m === 2) || ((s & 0x10) && m === 1);
    if (line && !this.statLine) this.if_ |= 2;
    this.statLine = !!line;
  }
  ppuStep(cyc) {
    if (!(this.lcdc & 0x80)) return;
    this.dot += cyc;
    for (;;) {
      if (this.mode === 2) {
        if (this.dot < 80) break;
        this.mode = 3; this.updateStat();
      } else if (this.mode === 3) {
        if (this.dot < 252) break;
        this.renderLine(); this.mode = 0; this.updateStat();
      } else if (this.mode === 0) {
        if (this.dot < 456) break;
        this.dot -= 456; this.ly++;
        if (this.ly === 144) { this.mode = 1; this.if_ |= 1; this.frameDone = true; }
        else this.mode = 2;
        this.updateStat();
      } else {
        if (this.dot < 456) break;
        this.dot -= 456; this.ly++;
        if (this.ly > 153) { this.ly = 0; this.winLine = 0; this.mode = 2; }
        this.updateStat();
      }
    }
  }
  renderLine() {
    const ly = this.ly, lcdc = this.lcdc, vram = this.vram, out = this.fb, bgIdx = this.lineBg;
    const base = ly * 160;
    if (lcdc & 1) {
      const map = (lcdc & 8) ? 0x1C00 : 0x1800, wmap = (lcdc & 0x40) ? 0x1C00 : 0x1800;
      const uns = lcdc & 0x10, bgp = this.bgp;
      const y = (ly + this.scy) & 255, row = (y >> 3) * 32, fy = (y & 7) * 2;
      const winOn = (lcdc & 0x20) && this.wy <= ly && this.wx <= 166;
      const winX = winOn ? this.wx - 7 : 999;
      const wrow = (this.winLine >> 3) * 32, wfy = (this.winLine & 7) * 2;
      for (let x = 0; x < 160; x++) {
        let t, py, px;
        if (x >= winX) { const wx = x - winX; t = vram[wmap + wrow + (wx >> 3)]; py = wfy; px = wx & 7; }
        else { const sx = (x + this.scx) & 255; t = vram[map + row + (sx >> 3)]; py = fy; px = sx & 7; }
        const ad = (uns ? t * 16 : 0x1000 + ((t << 24) >> 24) * 16) + py;
        const bit = 7 - px;
        const ci = ((vram[ad] >> bit) & 1) | (((vram[ad + 1] >> bit) & 1) << 1);
        bgIdx[x] = ci; out[base + x] = (bgp >> (ci * 2)) & 3;
      }
      if (winOn && winX < 160) this.winLine++;
    } else {
      for (let x = 0; x < 160; x++) { bgIdx[x] = 0; out[base + x] = 0; }
    }
    if (lcdc & 2) {
      const oam = this.oam, h = (lcdc & 4) ? 16 : 8, sel = this.sprSel;
      let n = 0;
      for (let i = 0; i < 40 && n < 10; i++) {
        const sy = oam[i * 4] - 16;
        if (ly >= sy && ly < sy + h) sel[n++] = i;
      }
      // sort by x then OAM index (lower = higher priority)
      for (let i = 1; i < n; i++) {
        const k = sel[i]; let j = i - 1;
        while (j >= 0 && (oam[sel[j] * 4 + 1] > oam[k * 4 + 1])) { sel[j + 1] = sel[j]; j--; }
        sel[j + 1] = k;
      }
      for (let s = n - 1; s >= 0; s--) {
        const o = sel[s] * 4;
        const sy = oam[o] - 16, sx = oam[o + 1] - 8, fl = oam[o + 3];
        let tile = oam[o + 2], r = ly - sy;
        if (fl & 0x40) r = h - 1 - r;
        if (h === 16) tile &= 0xFE;
        const ad = tile * 16 + r * 2, lo = vram[ad], hi = vram[ad + 1];
        const pal = (fl & 0x10) ? this.obp1 : this.obp0;
        for (let px = 0; px < 8; px++) {
          const x = sx + px;
          if (x < 0 || x >= 160) continue;
          const bit = (fl & 0x20) ? px : 7 - px;
          const ci = ((lo >> bit) & 1) | (((hi >> bit) & 1) << 1);
          if (!ci) continue;
          if ((fl & 0x80) && bgIdx[x]) continue;
          out[base + x] = (pal >> (ci * 2)) & 3;
        }
      }
    }
  }

  // ---------- timer / serial ----------
  tick(cyc) {
    this.div = (this.div + cyc) & 0xFFFF;
    if (this.tac & 4) {
      this.timaAcc += cyc;
      const per = [1024, 16, 64, 256][this.tac & 3];
      while (this.timaAcc >= per) {
        this.timaAcc -= per;
        if (++this.tima > 0xFF) { this.tima = this.tma; this.if_ |= 4; }
      }
    }
    if (this.serialT > 0) {
      this.serialT -= cyc;
      if (this.serialT <= 0) { this.sb = 0xFF; this.sc &= 0x7F; this.if_ |= 8; }
    }
    this.ppuStep(cyc);
    this.apu.step(cyc);
  }

  // ---------- CPU helpers ----------
  f8() { const v = this.read(this.pc); this.pc = (this.pc + 1) & 0xFFFF; return v; }
  f16() { const lo = this.f8(); return lo | (this.f8() << 8); }
  push(v) { this.sp = (this.sp - 1) & 0xFFFF; this.write(this.sp, v >> 8); this.sp = (this.sp - 1) & 0xFFFF; this.write(this.sp, v & 0xFF); }
  pop() { const lo = this.read(this.sp); this.sp = (this.sp + 1) & 0xFFFF; const hi = this.read(this.sp); this.sp = (this.sp + 1) & 0xFFFF; return lo | (hi << 8); }
  hl() { return (this.h << 8) | this.l; }
  setHL(v) { this.h = (v >> 8) & 0xFF; this.l = v & 0xFF; }
  getR(i) {
    switch (i) { case 0: return this.b; case 1: return this.c; case 2: return this.d; case 3: return this.e;
      case 4: return this.h; case 5: return this.l; case 6: return this.read(this.hl()); default: return this.a; }
  }
  setR(i, v) {
    switch (i) { case 0: this.b = v; break; case 1: this.c = v; break; case 2: this.d = v; break; case 3: this.e = v; break;
      case 4: this.h = v; break; case 5: this.l = v; break; case 6: this.write(this.hl(), v); break; default: this.a = v; }
  }
  getRR(i) {
    switch (i) { case 0: return (this.b << 8) | this.c; case 1: return (this.d << 8) | this.e;
      case 2: return (this.h << 8) | this.l; default: return this.sp; }
  }
  setRR(i, v) {
    v &= 0xFFFF;
    switch (i) { case 0: this.b = v >> 8; this.c = v & 0xFF; break; case 1: this.d = v >> 8; this.e = v & 0xFF; break;
      case 2: this.h = v >> 8; this.l = v & 0xFF; break; default: this.sp = v; }
  }
  cond(i) {
    switch (i) { case 0: return !(this.f & FZ); case 1: return !!(this.f & FZ); case 2: return !(this.f & FC); default: return !!(this.f & FC); }
  }
  alu(op, v) {
    const a = this.a;
    let r, cy;
    switch (op) {
      case 0: r = a + v; this.f = ((r & 0xFF) ? 0 : FZ) | (((a & 15) + (v & 15)) > 15 ? FH : 0) | (r > 0xFF ? FC : 0); this.a = r & 0xFF; break;
      case 1: cy = (this.f >> 4) & 1; r = a + v + cy; this.f = ((r & 0xFF) ? 0 : FZ) | (((a & 15) + (v & 15) + cy) > 15 ? FH : 0) | (r > 0xFF ? FC : 0); this.a = r & 0xFF; break;
      case 2: r = a - v; this.f = FN | ((r & 0xFF) ? 0 : FZ) | ((a & 15) < (v & 15) ? FH : 0) | (r < 0 ? FC : 0); this.a = r & 0xFF; break;
      case 3: cy = (this.f >> 4) & 1; r = a - v - cy; this.f = FN | ((r & 0xFF) ? 0 : FZ) | (((a & 15) - (v & 15) - cy) < 0 ? FH : 0) | (r < 0 ? FC : 0); this.a = r & 0xFF; break;
      case 4: this.a = a & v; this.f = (this.a ? 0 : FZ) | FH; break;
      case 5: this.a = a ^ v; this.f = this.a ? 0 : FZ; break;
      case 6: this.a = a | v; this.f = this.a ? 0 : FZ; break;
      default: r = a - v; this.f = FN | ((r & 0xFF) ? 0 : FZ) | ((a & 15) < (v & 15) ? FH : 0) | (r < 0 ? FC : 0); break;
    }
  }
  addSP(e) {
    const sp = this.sp, s = (e << 24) >> 24;
    this.f = (((sp & 15) + (e & 15)) > 15 ? FH : 0) | (((sp & 0xFF) + (e & 0xFF)) > 0xFF ? FC : 0);
    return (sp + s) & 0xFFFF;
  }
  cb() {
    const op = this.f8(), r = op & 7, n = (op >> 3) & 7;
    let v = this.getR(r);
    const grp = op >> 6;
    if (grp === 1) { this.f = (this.f & FC) | FH | ((v & (1 << n)) ? 0 : FZ); return r === 6 ? 12 : 8; }
    if (grp === 2) { this.setR(r, v & ~(1 << n)); return r === 6 ? 16 : 8; }
    if (grp === 3) { this.setR(r, v | (1 << n)); return r === 6 ? 16 : 8; }
    let c = 0;
    switch (n) {
      case 0: c = v >> 7; v = ((v << 1) | c) & 0xFF; break;
      case 1: c = v & 1; v = (v >> 1) | (c << 7); break;
      case 2: c = v >> 7; v = ((v << 1) | ((this.f >> 4) & 1)) & 0xFF; break;
      case 3: c = v & 1; v = (v >> 1) | (((this.f >> 4) & 1) << 7); break;
      case 4: c = v >> 7; v = (v << 1) & 0xFF; break;
      case 5: c = v & 1; v = (v >> 1) | (v & 0x80); break;
      case 6: v = ((v & 15) << 4) | (v >> 4); break;
      case 7: c = v & 1; v = v >> 1; break;
    }
    this.f = (v ? 0 : FZ) | (c ? FC : 0);
    this.setR(r, v);
    return r === 6 ? 16 : 8;
  }

  // Execute one instruction (or interrupt / halt slice); returns T-cycles
  step() {
    const pend = this.ie & this.if_ & 0x1F;
    if (pend) {
      this.halted = false;
      if (this.ime) {
        this.ime = false;
        let i = 0; while (!(pend & (1 << i))) i++;
        this.if_ &= ~(1 << i);
        this.push(this.pc); this.pc = 0x40 + i * 8;
        return 20;
      }
    }
    if (this.halted) return 4;
    const enableAfter = this.eiPending; this.eiPending = false;
    const op = this.f8();
    let cyc = CYC[op] * 4;
    let t, v;
    switch (op) {
      case 0x00: break;
      case 0x01: case 0x11: case 0x21: case 0x31: this.setRR(op >> 4, this.f16()); break;
      case 0x02: this.write((this.b << 8) | this.c, this.a); break;
      case 0x12: this.write((this.d << 8) | this.e, this.a); break;
      case 0x22: t = this.hl(); this.write(t, this.a); this.setHL(t + 1); break;
      case 0x32: t = this.hl(); this.write(t, this.a); this.setHL(t - 1); break;
      case 0x0A: this.a = this.read((this.b << 8) | this.c); break;
      case 0x1A: this.a = this.read((this.d << 8) | this.e); break;
      case 0x2A: t = this.hl(); this.a = this.read(t); this.setHL(t + 1); break;
      case 0x3A: t = this.hl(); this.a = this.read(t); this.setHL(t - 1); break;
      case 0x03: case 0x13: case 0x23: case 0x33: t = op >> 4; this.setRR(t, this.getRR(t) + 1); break;
      case 0x0B: case 0x1B: case 0x2B: case 0x3B: t = op >> 4; this.setRR(t, this.getRR(t) - 1); break;
      case 0x04: case 0x0C: case 0x14: case 0x1C: case 0x24: case 0x2C: case 0x34: case 0x3C:
        t = (op >> 3) & 7; v = (this.getR(t) + 1) & 0xFF; this.setR(t, v);
        this.f = (this.f & FC) | (v ? 0 : FZ) | ((v & 15) === 0 ? FH : 0); break;
      case 0x05: case 0x0D: case 0x15: case 0x1D: case 0x25: case 0x2D: case 0x35: case 0x3D:
        t = (op >> 3) & 7; v = (this.getR(t) - 1) & 0xFF; this.setR(t, v);
        this.f = (this.f & FC) | FN | (v ? 0 : FZ) | ((v & 15) === 15 ? FH : 0); break;
      case 0x06: case 0x0E: case 0x16: case 0x1E: case 0x26: case 0x2E: case 0x36: case 0x3E:
        this.setR((op >> 3) & 7, this.f8()); break;
      case 0x07: t = this.a >> 7; this.a = ((this.a << 1) | t) & 0xFF; this.f = t ? FC : 0; break;
      case 0x0F: t = this.a & 1; this.a = (this.a >> 1) | (t << 7); this.f = t ? FC : 0; break;
      case 0x17: t = this.a >> 7; this.a = ((this.a << 1) | ((this.f >> 4) & 1)) & 0xFF; this.f = t ? FC : 0; break;
      case 0x1F: t = this.a & 1; this.a = (this.a >> 1) | (((this.f >> 4) & 1) << 7); this.f = t ? FC : 0; break;
      case 0x08: t = this.f16(); this.write(t, this.sp & 0xFF); this.write((t + 1) & 0xFFFF, this.sp >> 8); break;
      case 0x09: case 0x19: case 0x29: case 0x39: {
        const hl = this.hl(), rr = this.getRR(op >> 4), r = hl + rr;
        this.f = (this.f & FZ) | (((hl & 0xFFF) + (rr & 0xFFF)) > 0xFFF ? FH : 0) | (r > 0xFFFF ? FC : 0);
        this.setHL(r & 0xFFFF); break;
      }
      case 0x10: this.f8(); break; // STOP
      case 0x18: t = this.f8(); this.pc = (this.pc + ((t << 24) >> 24)) & 0xFFFF; break;
      case 0x20: case 0x28: case 0x30: case 0x38:
        t = this.f8(); if (this.cond((op >> 3) & 3)) { this.pc = (this.pc + ((t << 24) >> 24)) & 0xFFFF; cyc += 4; } break;
      case 0x27: {
        let a = this.a, f = this.f;
        if (!(f & FN)) {
          if ((f & FC) || a > 0x99) { a += 0x60; f |= FC; }
          if ((f & FH) || (a & 15) > 9) a += 6;
        } else {
          if (f & FC) a -= 0x60;
          if (f & FH) a -= 6;
        }
        a &= 0xFF;
        this.a = a; this.f = (f & (FN | FC)) | (a ? 0 : FZ); break;
      }
      case 0x2F: this.a ^= 0xFF; this.f |= FN | FH; break;
      case 0x37: this.f = (this.f & FZ) | FC; break;
      case 0x3F: this.f = (this.f & FZ) | ((this.f & FC) ? 0 : FC); break;
      case 0x76: this.halted = true; break;
      case 0xC0: case 0xC8: case 0xD0: case 0xD8:
        if (this.cond((op >> 3) & 3)) { this.pc = this.pop(); cyc += 12; } break;
      case 0xC9: this.pc = this.pop(); break;
      case 0xD9: this.pc = this.pop(); this.ime = true; break;
      case 0xC1: case 0xD1: case 0xE1: t = this.pop(); this.setRR((op >> 4) & 3, t); break;
      case 0xF1: t = this.pop(); this.a = t >> 8; this.f = t & 0xF0; break;
      case 0xC5: case 0xD5: case 0xE5: this.push(this.getRR((op >> 4) & 3)); break;
      case 0xF5: this.push((this.a << 8) | this.f); break;
      case 0xC2: case 0xCA: case 0xD2: case 0xDA:
        t = this.f16(); if (this.cond((op >> 3) & 3)) { this.pc = t; cyc += 4; } break;
      case 0xC3: this.pc = this.f16(); break;
      case 0xE9: this.pc = this.hl(); break;
      case 0xC4: case 0xCC: case 0xD4: case 0xDC:
        t = this.f16(); if (this.cond((op >> 3) & 3)) { this.push(this.pc); this.pc = t; cyc += 12; } break;
      case 0xCD: t = this.f16(); this.push(this.pc); this.pc = t; break;
      case 0xC6: case 0xCE: case 0xD6: case 0xDE: case 0xE6: case 0xEE: case 0xF6: case 0xFE:
        this.alu((op >> 3) & 7, this.f8()); break;
      case 0xC7: case 0xCF: case 0xD7: case 0xDF: case 0xE7: case 0xEF: case 0xF7: case 0xFF:
        this.push(this.pc); this.pc = op & 0x38; break;
      case 0xCB: cyc = this.cb(); break;
      case 0xE0: this.write(0xFF00 | this.f8(), this.a); break;
      case 0xF0: this.a = this.read(0xFF00 | this.f8()); break;
      case 0xE2: this.write(0xFF00 | this.c, this.a); break;
      case 0xF2: this.a = this.read(0xFF00 | this.c); break;
      case 0xEA: this.write(this.f16(), this.a); break;
      case 0xFA: this.a = this.read(this.f16()); break;
      case 0xE8: this.sp = this.addSP(this.f8()); break;
      case 0xF8: this.setHL(this.addSP(this.f8())); break;
      case 0xF9: this.sp = this.hl(); break;
      case 0xF3: this.ime = false; return cyc;
      case 0xFB: this.eiPending = true; break;
      default:
        if (op >= 0x40 && op < 0x80) { this.setR((op >> 3) & 7, this.getR(op & 7)); }
        else if (op >= 0x80 && op < 0xC0) { this.alu((op >> 3) & 7, this.getR(op & 7)); }
        // illegal opcodes: treated as NOP
        break;
    }
    if (enableAfter) this.ime = true;
    return cyc;
  }

  // Run until one video frame completes
  runFrame() {
    this.frameDone = false;
    let total = 0;
    while (!this.frameDone && total < 70224 * 2) {
      const c = this.step();
      total += c;
      this.tick(c);
    }
  }

  setKey(bit, down) { const was = this.keys; if (down) this.keys |= (1 << bit); else this.keys &= ~(1 << bit); if (down && !(was & (1 << bit))) this.if_ |= 0x10; }

  // ---------- state ----------
  saveState() {
    const S = {};
    for (const k of ['a','f','b','c','d','e','h','l','sp','pc','ime','eiPending','halted','ie','if_','romBank','ramBank','ramEn',
      'mbcMode','bankHi','romOff','ramOff','rtcSel','div','tima','tma','tac','timaAcc','joySel','sb','sc','serialT','lcdc','stat',
      'scy','scx','ly','lyc','bgp','obp0','obp1','wy','wx','dma','mode','dot','winLine','statLine'])
      S[k] = this[k];
    S.vram = this.vram.slice(); S.wram = this.wram.slice(); S.oam = this.oam.slice(); S.hram = this.hram.slice(); S.ram = this.ram.slice();
    const ap = this.apu;
    S.apu = JSON.parse(JSON.stringify({ ch1: ap.ch1, ch2: ap.ch2, ch3: ap.ch3, ch4: ap.ch4, power: ap.power, nr50: ap.nr50, nr51: ap.nr51, fs: ap.fs, fsStep: ap.fsStep }));
    S.apuRegs = ap.regs.slice(); S.wave = ap.wave.slice();
    S.title = this.title; S.v = 1;
    return S;
  }
  loadState(S) {
    for (const k in S) {
      if (['vram','wram','oam','hram','ram','apu','apuRegs','wave','title','v'].includes(k)) continue;
      this[k] = S[k];
    }
    this.vram.set(S.vram); this.wram.set(S.wram); this.oam.set(S.oam); this.hram.set(S.hram);
    if (S.ram.length === this.ram.length) this.ram.set(S.ram);
    const ap = this.apu; Object.assign(ap.ch1, S.apu.ch1); Object.assign(ap.ch2, S.apu.ch2);
    Object.assign(ap.ch3, S.apu.ch3); Object.assign(ap.ch4, S.apu.ch4);
    ap.power = S.apu.power; ap.nr50 = S.apu.nr50; ap.nr51 = S.apu.nr51; ap.fs = S.apu.fs; ap.fsStep = S.apu.fsStep;
    ap.regs.set(S.apuRegs); ap.wave.set(S.wave);
    this.ramDirty = true;
  }
}

root.GB = GB;
if (typeof module !== 'undefined') module.exports = GB;
})(typeof self !== 'undefined' ? self : globalThis);
