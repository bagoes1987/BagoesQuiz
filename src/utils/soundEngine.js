// Multi-layer Web Audio upbeat music & SFX engine for BagoesQuiz (no external audio files needed)

const TRACKS = {
  semangat: {
    label: 'Semangat',
    stepMs: 195, // ~153 BPM eighth-note drive
    // Classic uplifting Fmaj7 -> G6 -> Em7 -> Am7 progression (32 steps = 4 bars)
    melody: [
      659.25, 0, 783.99, 659.25, 880.0, 0, 783.99, 587.33,
      659.25, 783.99, 0, 880.0, 1046.5, 0, 880.0, 783.99,
      659.25, 0, 587.33, 523.25, 587.33, 659.25, 0, 783.99,
      880.0, 0, 783.99, 659.25, 523.25, 0, 587.33, 0
    ],
    bass: [
      174.61, 0, 349.23, 0, 174.61, 0, 349.23, 0,
      196.0, 0, 392.0, 0, 196.0, 0, 392.0, 0,
      164.81, 0, 329.63, 0, 164.81, 0, 329.63, 0,
      220.0, 0, 440.0, 0, 196.0, 0, 220.0, 0
    ],
    chords: {
      0: [349.23, 440.0, 523.25, 659.25],
      8: [392.0, 493.88, 587.33, 659.25],
      16: [329.63, 392.0, 493.88, 587.33],
      24: [220.0, 329.63, 392.0, 523.25]
    },
    drums: true
  },
  ceria: {
    label: 'Ceria',
    stepMs: 180,
    melody: [
      523.25, 659.25, 783.99, 0, 1046.5, 0, 783.99, 659.25,
      587.33, 698.46, 880.0, 0, 783.99, 0, 659.25, 587.33,
      523.25, 0, 659.25, 783.99, 880.0, 0, 783.99, 659.25,
      587.33, 659.25, 783.99, 880.0, 1046.5, 0, 783.99, 0
    ],
    bass: [
      130.81, 0, 261.63, 0, 196.0, 0, 261.63, 0,
      174.61, 0, 349.23, 0, 196.0, 0, 293.66, 0,
      130.81, 0, 261.63, 0, 164.81, 0, 329.63, 0,
      196.0, 0, 293.66, 0, 130.81, 0, 196.0, 0
    ],
    chords: {
      0: [261.63, 329.63, 392.0],
      8: [349.23, 440.0, 523.25],
      16: [261.63, 329.63, 392.0],
      24: [392.0, 493.88, 587.33]
    },
    drums: true
  },
  santai: {
    label: 'Fokus',
    stepMs: 265,
    melody: [
      659.25, 0, 587.33, 0, 523.25, 0, 0, 440.0,
      523.25, 0, 587.33, 0, 659.25, 0, 0, 0,
      587.33, 0, 523.25, 0, 440.0, 0, 0, 392.0,
      440.0, 0, 523.25, 0, 392.0, 0, 0, 0
    ],
    bass: [
      174.61, 0, 0, 0, 0, 0, 220.0, 0,
      196.0, 0, 0, 0, 0, 0, 246.94, 0,
      164.81, 0, 0, 0, 0, 0, 196.0, 0,
      220.0, 0, 0, 0, 196.0, 0, 0, 0
    ],
    chords: {
      0: [349.23, 440.0, 523.25, 659.25],
      8: [392.0, 493.88, 587.33],
      16: [329.63, 392.0, 493.88, 587.33],
      24: [220.0, 329.63, 392.0, 523.25]
    },
    drums: false
  }
};

export const TRACK_ORDER = ['semangat', 'ceria', 'santai'];

class QuizSoundEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.musicGain = null;
    this.sfxGain = null;
    this.noiseBuffer = null;
    this.isPlayingMusic = false;
    this.isMuted = false;
    this.trackId = 'semangat';
    this.stepIndex = 0;
    this.timerId = null;
    this.ducked = false;
    this.sfxHoldUntil = 0;
    this.sfxRestoreTimer = null;
  }

  ensureContext() {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.musicGain = this.ctx.createGain();
      this.sfxGain = this.ctx.createGain();

      this.masterGain.gain.value = 0.88;
      this.musicGain.gain.value = 0.22;
      this.sfxGain.gain.value = 0.58;

      this.musicGain.connect(this.masterGain);
      this.sfxGain.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);

      // Short white-noise buffer for crisp soft hi-hat groove
      const len = Math.floor(this.ctx.sampleRate * 0.06);
      this.noiseBuffer = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = this.noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  holdMusicForSfx(durationMs = 950) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    this.sfxHoldUntil = Date.now() + durationMs;
    if (this.musicGain) {
      const now = ctx.currentTime;
      this.musicGain.gain.cancelScheduledValues(now);
      this.musicGain.gain.setTargetAtTime(0.008, now, 0.025);
    }
    clearTimeout(this.sfxRestoreTimer);
    this.sfxRestoreTimer = setTimeout(() => {
      if (this.musicGain && this.ctx && Date.now() >= this.sfxHoldUntil - 30) {
        this.musicGain.gain.setTargetAtTime(
          this.ducked ? 0.04 : 0.22,
          this.ctx.currentTime,
          0.14
        );
      }
    }, durationMs);
  }

  playTone({ freq, duration = 0.18, type = 'triangle', volume = 0.3, delay = 0, filterFreq = 0, target = 'music' }) {
    const ctx = this.ensureContext();
    if (!ctx || (target !== 'sfx' && this.isMuted)) return;

    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(Math.max(0.001, volume), now + 0.015);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    if (filterFreq > 0) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(filterFreq, now);
      osc.connect(filter);
      filter.connect(env);
    } else {
      osc.connect(env);
    }

    env.connect(target === 'sfx' ? this.sfxGain : this.musicGain);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playSoftKick(volume = 0.38) {
    const ctx = this.ensureContext();
    if (!ctx || this.isMuted) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(132, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.09);

    env.gain.setValueAtTime(volume, now);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);

    osc.connect(env);
    env.connect(this.musicGain);
    osc.start(now);
    osc.stop(now + 0.12);
  }

  playSoftHat(volume = 0.075) {
    const ctx = this.ensureContext();
    if (!ctx || this.isMuted || !this.noiseBuffer) return;
    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(6800, now);

    const env = ctx.createGain();
    env.gain.setValueAtTime(volume, now);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);

    src.connect(hp);
    hp.connect(env);
    env.connect(this.musicGain);
    src.start(now);
  }

  scheduleStep() {
    if (!this.isPlayingMusic || this.isMuted || Date.now() < this.sfxHoldUntil) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    const track = TRACKS[this.trackId] || TRACKS.semangat;
    const idx = this.stepIndex % track.melody.length;

    // 1. Warm Chord Pad on bar downbeats (0, 8, 16, 24)
    const chord = track.chords[idx];
    if (chord) {
      for (const note of chord) {
        this.playTone({
          freq: note,
          duration: (track.stepMs * 7.5) / 1000,
          type: 'triangle',
          volume: 0.11,
          filterFreq: 1400,
          target: 'music'
        });
      }
    }

    // 2. Bouncy Bassline
    const bassFreq = track.bass[idx];
    if (bassFreq > 0) {
      this.playTone({
        freq: bassFreq,
        duration: 0.2,
        type: 'triangle',
        volume: 0.34,
        filterFreq: 750,
        target: 'music'
      });
    }

    // 3. Bright Plucked Lead Melody
    const melFreq = track.melody[idx];
    if (melFreq > 0) {
      this.playTone({
        freq: melFreq,
        duration: 0.22,
        type: 'triangle',
        volume: 0.28,
        filterFreq: 2800,
        target: 'music'
      });
      this.playTone({
        freq: melFreq,
        duration: 0.14,
        type: 'sine',
        volume: 0.22,
        target: 'music'
      });
    }

    // 4. Crisp Light Rhythm Pulse
    if (track.drums) {
      if (idx % 4 === 0) this.playSoftKick(0.36);
      if (idx % 2 === 1) this.playSoftHat(0.065);
    }

    this.stepIndex = (this.stepIndex + 1) % track.melody.length;
  }

  getTrackLabel() {
    return (TRACKS[this.trackId] || TRACKS.semangat).label;
  }

  setTrack(trackId) {
    if (!TRACKS[trackId]) return;
    this.trackId = trackId;
    this.stepIndex = 0;
    if (this.isPlayingMusic && !this.isMuted) {
      this.stopMusic();
      this.startMusic();
    }
  }

  cycleTrack() {
    const curIdx = TRACK_ORDER.indexOf(this.trackId);
    const nextId = TRACK_ORDER[(curIdx + 1) % TRACK_ORDER.length];
    this.setTrack(nextId);
    return nextId;
  }

  startMusic() {
    this.isMuted = false;
    this.ensureContext();
    if (this.isPlayingMusic) return;
    this.isPlayingMusic = true;

    const track = TRACKS[this.trackId] || TRACKS.semangat;
    clearInterval(this.timerId);
    this.timerId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      this.scheduleStep();
    }, track.stepMs);
  }

  stopMusic() {
    this.isPlayingMusic = false;
    clearInterval(this.timerId);
    this.timerId = null;
  }

  setMuted(muted) {
    this.isMuted = Boolean(muted);
    if (this.isMuted) {
      this.stopMusic();
    } else {
      this.startMusic();
    }
  }

  setDucking(active) {
    this.ducked = Boolean(active);
    if (this.musicGain && this.ctx && Date.now() >= this.sfxHoldUntil) {
      this.musicGain.gain.setTargetAtTime(
        this.ducked ? 0.04 : 0.22,
        this.ctx.currentTime,
        0.08
      );
    }
  }

  playSelectPop() {
    this.playTone({ freq: 587.33, duration: 0.07, type: 'sine', volume: 0.28, target: 'sfx' });
  }

  playCorrectChime() {
    // Temporarily pause & duck backsound so correct jingle rings cleanly with zero clash
    this.holdMusicForSfx(950);
    const baseDelay = 0.04;
    this.playTone({ freq: 523.25, duration: 0.13, type: 'triangle', volume: 0.55, delay: baseDelay, target: 'sfx' });
    this.playTone({ freq: 659.25, duration: 0.13, type: 'triangle', volume: 0.55, delay: baseDelay + 0.09, target: 'sfx' });
    this.playTone({ freq: 783.99, duration: 0.14, type: 'triangle', volume: 0.58, delay: baseDelay + 0.18, target: 'sfx' });
    this.playTone({ freq: 1046.5, duration: 0.38, type: 'sine', volume: 0.65, delay: baseDelay + 0.27, target: 'sfx' });
    this.playTone({ freq: 1567.98, duration: 0.3, type: 'sine', volume: 0.25, delay: baseDelay + 0.29, target: 'sfx' });
  }

  playWrongTone() {
    // Temporarily pause & duck backsound so wrong-answer cue plays solo without clash
    this.holdMusicForSfx(850);
    const baseDelay = 0.04;
    this.playTone({ freq: 349.23, duration: 0.16, type: 'triangle', volume: 0.52, delay: baseDelay, filterFreq: 1100, target: 'sfx' });
    this.playTone({ freq: 311.13, duration: 0.18, type: 'triangle', volume: 0.52, delay: baseDelay + 0.14, filterFreq: 1000, target: 'sfx' });
    this.playTone({ freq: 246.94, duration: 0.36, type: 'sine', volume: 0.58, delay: baseDelay + 0.28, filterFreq: 900, target: 'sfx' });
  }

  playNavTick() {
    if (this.isMuted) return;
    this.playTone({ freq: 440.0, duration: 0.06, type: 'sine', volume: 0.2, target: 'sfx' });
  }

  playFinishFanfare() {
    this.holdMusicForSfx(1400);
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((f, i) => {
      this.playTone({
        freq: f,
        duration: i === notes.length - 1 ? 0.5 : 0.16,
        type: 'triangle',
        volume: 0.55,
        delay: 0.04 + i * 0.11,
        target: 'sfx'
      });
    });
  }
}

export const soundEngine = new QuizSoundEngine();
