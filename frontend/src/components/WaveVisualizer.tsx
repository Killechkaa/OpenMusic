import React, { useEffect, useRef } from 'react';
import { hexToRgba } from '../themes';

interface WaveVisualizerProps {
  analyser: AnalyserNode | null;
  playing: boolean;
  accent: string;
  accent2: string;
  artwork?: string | null;
  className?: string;
}

/* ------------------------------------------------------------------ *
 * Colour helpers
 * ------------------------------------------------------------------ */

function parseHex(hex: string): [number, number, number] {
  const value = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#7DD3FC';
  return [
    parseInt(value.slice(1, 3), 16),
    parseInt(value.slice(3, 5), 16),
    parseInt(value.slice(5, 7), 16),
  ];
}

function mixHex(a: string, b: string, t: number): string {
  const [r1, g1, b1] = parseHex(a);
  const [r2, g2, b2] = parseHex(b);
  const k = Math.min(1, Math.max(0, t));
  const r = Math.round(r1 + (r2 - r1) * k);
  const g = Math.round(g1 + (g2 - g1) * k);
  const bl = Math.round(b1 + (b2 - b1) * k);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ *
 * Energy type
 * ------------------------------------------------------------------ */

interface Energy {
  bass: number;
  mid: number;
  treble: number;
}

/* ------------------------------------------------------------------ *
 * Organic plasma sphere — soft pulsing core + 3D light particles
 * ------------------------------------------------------------------ */

const PARTICLE_COUNT = 160;
const CORE_RADIUS = 0.4;

interface Particle {
  x: number;
  y: number;
  size: number;
  speed: number;
  angle: number;
  angleSpeed: number;
  depth: number;
  opacity: number;
}

function createParticles(): Particle[] {
  const particles: Particle[] = [];
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    const angle = Math.random() * Math.PI * 2;
    const depth = Math.random() * 0.8 + 0.1;
    const size = 1 + Math.random() * 2;
    const angleSpeed = 0.01 + Math.random() * 0.05;
    particles.push({
      x: Math.cos(angle) * depth,
      y: Math.sin(angle) * depth,
      size,
      speed: 0.005 + Math.random() * 0.02,
      angle,
      angleSpeed,
      depth,
      opacity: 0.3 + Math.random() * 0.7,
    });
  }
  return particles;
}

function updateParticles(particles: Particle[], bassEnergy: number): void {
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    const particle = particles[i];
    particle.angle += particle.angleSpeed;
    particle.x = Math.cos(particle.angle) * particle.depth;
    particle.y = Math.sin(particle.angle) * particle.depth;
    const boost = 1 + bassEnergy * 0.6;
    particle.size = (1 + Math.random() * 2) * boost;
    particle.opacity = (0.3 + Math.random() * 0.7) * Math.min(1, 0.5 + bassEnergy * 0.6);
  }
}

/**
 * Soft, pulsing light core built with overlapping radial gradients that
 * fade to full transparency at the edges — no hard borders, no strokes.
 */
function drawCore(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  base: number,
  energy: Energy,
  t: number,
): void {
  const pulse = 1 + Math.sin(t * 2.5) * 0.04;
  const coreRadius = base * CORE_RADIUS * (1 + energy.bass * 0.12) * pulse;
  const accent1 = mixHex('#FFD600', '#FFFFFF', 0.15);
  const accent2 = mixHex('#FF9E00', '#FFFFFF', 0.05);
  const bass = energy.bass;

  // Outer glow — large, soft, fades to transparent
  const outerGlow = ctx.createRadialGradient(cx, cy, coreRadius * 0.2, cx, cy, coreRadius * 3);
  outerGlow.addColorStop(0, hexToRgba(accent1, Math.min(1, 0.4 + bass * 0.25)));
  outerGlow.addColorStop(0.5, hexToRgba(accent2, Math.min(1, 0.2 + bass * 0.12)));
  outerGlow.addColorStop(1, 'rgba(0,0,0,0)');

  ctx.globalCompositeOperation = 'lighter';
  ctx.fillStyle = outerGlow;
  ctx.beginPath();
  ctx.arc(cx, cy, coreRadius * 3, 0, Math.PI * 2);
  ctx.fill();

  // Inner hot core — bright centre, fully transparent edge
  const innerGlow = ctx.createRadialGradient(cx, cy, coreRadius * 0.15, cx, cy, coreRadius * 1.4);
  innerGlow.addColorStop(0, hexToRgba('#FFF8E0', Math.min(1, 0.7 + bass * 0.3)));
  innerGlow.addColorStop(0.3, hexToRgba(accent1, Math.min(1, 0.5 + bass * 0.2)));
  innerGlow.addColorStop(0.7, hexToRgba(accent2, Math.min(1, 0.25 + bass * 0.1)));
  innerGlow.addColorStop(1, 'rgba(0,0,0,0)');

  ctx.fillStyle = innerGlow;
  ctx.beginPath();
  ctx.arc(cx, cy, coreRadius * 1.4, 0, Math.PI * 2);
  ctx.fill();
}

/* ------------------------------------------------------------------ *
 * Main component
 * ------------------------------------------------------------------ */

export const WaveVisualizer: React.FC<WaveVisualizerProps> = ({
  analyser,
  playing,
  accent,
  accent2,
  artwork,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(analyser);
  const playingRef = useRef(playing);
  const energyRef = useRef<Energy>({ bass: 0, mid: 0, treble: 0 });
  const particlesRef = useRef<Particle[]>(createParticles());
  const accentRef = useRef(accent);
  const accent2Ref = useRef(accent2);

  useEffect(() => { analyserRef.current = analyser; }, [analyser]);
  useEffect(() => { playingRef.current = playing; }, [playing]);
  useEffect(() => { accentRef.current = accent; }, [accent]);
  useEffect(() => { accent2Ref.current = accent2; }, [accent2]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let dataBuffer: Uint8Array<ArrayBuffer> | null = null;
    let raf = 0;
    let running = false;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(160, rect.width);
      height = Math.max(160, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);

    const sample = (): Energy | null => {
      const node = analyserRef.current;
      if (!node || node.frequencyBinCount <= 0) return null;
      const binCount = node.frequencyBinCount;
      if (!dataBuffer || dataBuffer.length !== binCount) {
        dataBuffer = new Uint8Array(new ArrayBuffer(binCount));
      }
      node.getByteFrequencyData(dataBuffer);
      const avg = (from: number, to: number) => {
        let sum = 0;
        const end = Math.min(to, binCount);
        for (let i = from; i < end; i += 1) sum += dataBuffer![i];
        return sum / Math.max(1, end - from) / 255;
      };
      return {
        bass: avg(0, Math.max(3, Math.floor(binCount * 0.09))),
        mid: avg(Math.floor(binCount * 0.09), Math.floor(binCount * 0.42)),
        treble: avg(Math.floor(binCount * 0.42), binCount),
      };
    };

    const draw = (now: number) => {
      const t = now / 1000;
      const measured = sample();
      const isPlaying = playingRef.current;
      const synthetic: Energy = {
        bass: isPlaying ? 0.42 + Math.sin(t * 1.7) * 0.17 + Math.sin(t * 0.53) * 0.1 : 0.1,
        mid: isPlaying ? 0.34 + Math.sin(t * 1.1 + 1.4) * 0.14 : 0.07,
        treble: isPlaying ? 0.22 + Math.sin(t * 2.6 + 2.2) * 0.11 : 0.05,
      };
      const target = measured || synthetic;
      const energy = energyRef.current;
      energy.bass += (target.bass - energy.bass) * (target.bass > energy.bass ? 0.5 : 0.09);
      energy.mid += (target.mid - energy.mid) * 0.18;
      energy.treble += (target.treble - energy.treble) * 0.24;

      const base = Math.min(width, height) * 0.44;
      const cx = width / 2;
      const cy = height / 2;

      ctx.clearRect(0, 0, width, height);

      // Ambient coloured wash — soft light behind the core
      ctx.globalCompositeOperation = 'source-over';
      const wash = ctx.createRadialGradient(cx, cy, base * 0.1, cx, cy, base * 1.9);
      wash.addColorStop(0, hexToRgba(accentRef.current || '#FFD600', 0.12 + energy.bass * 0.12));
      wash.addColorStop(0.45, hexToRgba(accent2Ref.current || '#FF5500', 0.08 + energy.mid * 0.06));
      wash.addColorStop(0.75, hexToRgba('#E11D48', 0.04));
      wash.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = wash;
      ctx.fillRect(0, 0, width, height);

      // Pulsing organic core (no stroke, no sharp edges)
      drawCore(ctx, cx, cy, base, energy, t);

      // 3D particle swarm
      updateParticles(particlesRef.current, energy.bass);
      const particles = particlesRef.current;
      ctx.globalCompositeOperation = 'lighter';
      for (const particle of particles) {
        const px = cx + particle.x * base * 0.85;
        const py = cy + particle.y * base * 0.85;
        // Depth effect: bigger + brighter = closer
        const depthFactor = 0.3 + particle.depth * 0.7;
        const size = particle.size * depthFactor;
        const alpha = particle.opacity * depthFactor;
        ctx.fillStyle = hexToRgba('#FFD600', alpha);
        ctx.beginPath();
        ctx.arc(px, py, size, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      raf = window.requestAnimationFrame(draw);
    };

    const start = () => {
      if (running) return;
      running = true;
      raf = window.requestAnimationFrame(draw);
    };

    const stop = () => {
      running = false;
      window.cancelAnimationFrame(raf);
    };

    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };

    document.addEventListener('visibilitychange', onVisibility);
    start();

    return () => {
      stop();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return <canvas ref={canvasRef} className={`wave-visualizer ${className}`} aria-hidden="true" />;
};