// Polyphonic Web Audio background music & SFX engine for BagoesQuiz (zero external MP3 dependency)

class QuizSoundEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.musicGain = null;
    this.sfxGain = null;
    this.isPlayingMusic = false;
    this.isMuted = false;
    this.stepIndex = 0;
    this.timerId = null;
    this.ducked = false;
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

      this.masterGain.gain.value = 0.85;
      this.musicGain.gain.value = 0.22;
      this.sfxGain.gain.value = 0.35;

      this.musicGain.connect(this.masterGain);
      this.sfxGain.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTone({ freq, duration = 0.18, type = 'triangle', volume = 0.3, delay = 0, target = 'music' }) {
    const ctx = this.ensureContext();
    if (!ctx || this.isMuted) return;

    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(Math.max(0.001, volume), now + 0.018);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(env);
    env.connect(target === 'sfx' ? this.sfxGain : this.musicGain);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  // Cheerful Wayground/Quizizz-inspired marimba classroom groove (16-step loop in C Major / A Minor / F Major / G Major)
  scheduleStep() {
    if (!this.isPlayingMusic || this.isMuted) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    // Frequencies (Hz)
    // C4=261.63, D4=293.66, E4=329.63, F4=349.23, G4=392.00, A4=440.00, B4=493.88, C5=523.25, D5=587.33, E5=659.25, G5=783.99
    const melodyPattern = [
      523.25, 0, 659.25, 587.33, 523.25, 0, 392.0, 440.0,
      523.25, 0, 587.33, 659.25, 783.99, 0, 659.25, 523.25,
      440.0, 0, 523.25, 659.25, 587.33, 0, 523.25, 440.0,
      392.0, 440.0, 523.25, 0, 587.33, 0, 523.25, 0
    ];

    const bassPattern = [
      130.81, 0, 0, 0, 196.0, 0, 0, 0,
      164.81, 0, 0, 0, 196.0, 0, 0, 0,
      174.61, 0, 0, 0, 130.81, 0, 0, 0,
      196.0, 0, 0, 0, 146.83, 0, 196.0, 0
    ];

    const idx = this.stepIndex % melodyPattern.length;
    const mel = melodyPattern[idx];
    const bass = bassPattern[idx];

    if (mel > 0) {
      // Soft wooden marimba-like tone (sine + quiet octave harmonic)
      this.playTone({ freq: mel, duration: 0.21, type: 'sine', volume: 0.42, target: 'music' });
      this.playTone({ freq: mel * 2, duration: 0.08, type: 'triangle', volume: 0.08, target: 'music' });
    }

    if (bass > 0) {
      this.playTone({ freq: bass, duration: 0.32, type: 'triangle', volume: 0.34, target: 'music' });
    }

    this.stepIndex = (this.stepIndex + 1) % melodyPattern.length;
  }

  startMusic() {
    this.isMuted = false;
    this.ensureContext();
    if (this.isPlayingMusic) return;
    this.isPlayingMusic = true;

    clearInterval(this.timerId);
    // ~125 BPM eighth-note groove (240ms per step)
    this.timerId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      this.scheduleStep();
    }, 240);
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
    if (this.musicGain && this.ctx) {
      this.musicGain.gain.setTargetAtTime(
        this.ducked ? 0.04 : 0.22,
        this.ctx.currentTime,
        0.08
      );
    }
  }

  playSelectPop() {
    if (this.isMuted) return;
    this.playTone({ freq: 587.33, duration: 0.09, type: 'sine', volume: 0.45, target: 'sfx' });
    this.playTone({ freq: 880.0, duration: 0.14, type: 'triangle', volume: 0.35, delay: 0.05, target: 'sfx' });
  }

  playCorrectChime() {
    if (this.isMuted) return;
    this.playTone({ freq: 523.25, duration: 0.11, type: 'triangle', volume: 0.48, target: 'sfx' });
    this.playTone({ freq: 659.25, duration: 0.12, type: 'triangle', volume: 0.48, delay: 0.08, target: 'sfx' });
    this.playTone({ freq: 783.99, duration: 0.24, type: 'sine', volume: 0.5, delay: 0.16, target: 'sfx' });
  }

  playWrongTone() {
    if (this.isMuted) return;
    this.playTone({ freq: 329.63, duration: 0.14, type: 'sine', volume: 0.4, target: 'sfx' });
    this.playTone({ freq: 261.63, duration: 0.24, type: 'sine', volume: 0.38, delay: 0.11, target: 'sfx' });
  }

  playNavTick() {
    if (this.isMuted) return;
    this.playTone({ freq: 440.0, duration: 0.07, type: 'sine', volume: 0.25, target: 'sfx' });
  }

  playFinishFanfare() {
    if (this.isMuted) return;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((f, i) => {
      this.playTone({
        freq: f,
        duration: i === notes.length - 1 ? 0.45 : 0.16,
        type: 'triangle',
        volume: 0.45,
        delay: i * 0.11,
        target: 'sfx'
      });
    });
  }
}

export const soundEngine = new QuizSoundEngine();
