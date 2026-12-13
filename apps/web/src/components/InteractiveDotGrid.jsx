import { useEffect, useRef } from 'react';
import { useTheme } from '../util/themeContext.js';

/**
 * Full-page architectural dot grid that reacts smoothly to cursor proximity
 * and fades gently with a radial viewport mask.
 */
export function InteractiveDotGrid() {
  const canvasRef = useRef(null);
  const { isDark } = useTheme();
  const isDarkRef = useRef(isDark);

  useEffect(() => {
    isDarkRef.current = isDark;
  }, [isDark]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const SPACING = 26;
    const RADIUS = 155;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = 0;

    const pointer = { x: -9999, y: -9999, active: false };
    const smooth = { x: -9999, y: -9999 };

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function onPointerMove(e) {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      if (!pointer.active) {
        smooth.x = e.clientX;
        smooth.y = e.clientY;
        pointer.active = true;
      }
    }

    function onPointerLeave() {
      pointer.active = false;
    }

    function draw() {
      if (pointer.active) {
        smooth.x += (pointer.x - smooth.x) * 0.18;
        smooth.y += (pointer.y - smooth.y) * 0.18;
      } else {
        smooth.x += (-9999 - smooth.x) * 0.08;
        smooth.y += (-9999 - smooth.y) * 0.08;
      }

      ctx.clearRect(0, 0, width, height);

      // Subtle warm spotlight under cursor
      if (pointer.active) {
        const glow = ctx.createRadialGradient(smooth.x, smooth.y, 0, smooth.x, smooth.y, RADIUS);
        glow.addColorStop(0, 'rgba(255, 90, 31, 0.09)');
        glow.addColorStop(0.55, 'rgba(255, 210, 63, 0.04)');
        glow.addColorStop(1, 'rgba(255, 90, 31, 0)');
        ctx.fillStyle = glow;
        ctx.fillRect(smooth.x - RADIUS, smooth.y - RADIUS, RADIUS * 2, RADIUS * 2);
      }

      const cols = Math.ceil(width / SPACING) + 1;
      const rows = Math.ceil(height / SPACING) + 1;

      for (let r = 0; r < rows; r += 1) {
        const baseY = r * SPACING;
        for (let c = 0; c < cols; c += 1) {
          const baseX = c * SPACING;
          const dx = baseX - smooth.x;
          const dy = baseY - smooth.y;
          const dist = Math.hypot(dx, dy);

          if (dist < RADIUS && pointer.active) {
            const force = 1 - dist / RADIUS;
            const eased = force * force;
            const push = eased * 7;
            const angle = Math.atan2(dy, dx);
            const drawX = baseX + Math.cos(angle) * push;
            const drawY = baseY + Math.sin(angle) * push;
            const dotRadius = 1.15 + eased * 1.65;

            const baseR = isDarkRef.current ? 56 : 205;
            const baseG = isDarkRef.current ? 65 : 203;
            const baseB = isDarkRef.current ? 84 : 194;
            const red = Math.round(baseR + (255 - baseR) * eased);
            const green = Math.round(baseG + (90 - baseG) * eased);
            const blue = Math.round(baseB + (31 - baseB) * eased);
            const alpha = (isDarkRef.current ? 0.55 : 0.65) + eased * 0.35;

            ctx.fillStyle = `rgba(${red}, ${green}, ${blue}, ${alpha})`;
            ctx.beginPath();
            ctx.arc(drawX, drawY, dotRadius, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.fillStyle = isDarkRef.current
              ? 'rgba(71, 85, 105, 0.48)'
              : 'rgba(180, 177, 166, 0.55)';
            ctx.beginPath();
            ctx.arc(baseX, baseY, 1.1, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      rafId = window.requestAnimationFrame(draw);
    }

    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('mouseleave', onPointerLeave);
    rafId = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('mouseleave', onPointerLeave);
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
      style={{
        maskImage:
          'radial-gradient(ellipse 88% 82% at 50% 38%, rgba(0,0,0,1) 48%, rgba(0,0,0,0.35) 80%, rgba(0,0,0,0) 100%)',
        WebkitMaskImage:
          'radial-gradient(ellipse 88% 82% at 50% 38%, rgba(0,0,0,1) 48%, rgba(0,0,0,0.35) 80%, rgba(0,0,0,0) 100%)',
      }}
    >
      <canvas ref={canvasRef} className="block h-full w-full" />
    </div>
  );
}
