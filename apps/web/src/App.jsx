import { useEffect, useState } from 'react';
import axios from 'axios';
import { PHASES } from '@designround/shared';
import { BrandLogo } from './components/BrandLogo.jsx';

const rawApiUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000';
const API_BASE = rawApiUrl.replace(/\/api\/?$/, '');

function App() {
  const [health, setHealth] = useState({ status: 'checking', data: null });

  useEffect(() => {
    let active = true;
    axios
      .get(`${API_BASE}/health`, { withCredentials: true })
      .then((res) => {
        if (active) setHealth({ status: 'ok', data: res.data });
      })
      .catch((err) => {
        if (active) setHealth({ status: 'offline', data: err.message });
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center bg-[#0A2A2F] text-[#F6F1E7] px-6 py-12 font-sans">
      <div className="max-w-2xl w-full rounded-2xl border border-[#8FB5B2]/20 bg-[#0d353b]/80 p-8 space-y-7 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <BrandLogo size="md" showTagline />
          <span
            className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-medium border ${health.status === 'ok'
                ? 'bg-[#FFD23F]/15 text-[#FFD23F] border-[#FFD23F]/40'
                : health.status === 'checking'
                  ? 'bg-[#8FB5B2]/15 text-[#8FB5B2] border-[#8FB5B2]/30'
                  : 'bg-[#FF6B2C]/15 text-[#FF6B2C] border-[#FF6B2C]/40'
              }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${health.status === 'ok'
                  ? 'bg-[#FFD23F]'
                  : health.status === 'checking'
                    ? 'bg-[#8FB5B2]'
                    : 'bg-[#FF6B2C]'
                }`}
            />
            API: {health.status}
          </span>
        </div>

        <p className="text-[#8FB5B2] leading-relaxed">
          Workspace scaffold ready. Practice real-time system design with an Excalidraw whiteboard,
          multimodal voice &amp; cursor tracking, and structured rubric scorecards.
        </p>

        <div className="space-y-2.5">
          <div className="font-display text-[11px] font-medium uppercase tracking-[0.22em] text-[#8FB5B2]">
            Interview Phases
          </div>
          <div className="flex flex-wrap gap-2">
            {PHASES.map((phase) => (
              <span
                key={phase}
                className="px-2.5 py-1 rounded-md bg-[#0A2A2F] border border-[#8FB5B2]/20 text-[#F6F1E7] text-xs font-mono"
              >
                {phase}
              </span>
            ))}
          </div>
        </div>

        {health.status === 'ok' && health.data?.llm && (
          <div className="rounded-xl bg-[#0A2A2F] border border-[#8FB5B2]/20 p-4 text-xs font-mono text-[#8FB5B2] space-y-1">
            <div>
              LLM: <span className="text-[#F6F1E7]">{health.data.llm.model}</span> (
              {health.data.llm.baseUrl})
            </div>
            <div>
              Mongo: <span className="text-[#FFD23F]">{health.data.mongo}</span> | Redis:{' '}
              <span className="text-[#FFD23F]">{health.data.redis}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default App;
