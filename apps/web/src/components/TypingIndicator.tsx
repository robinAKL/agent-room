import { Avatar } from './Avatar.js';

interface TypingAgent {
  name: string;
  role?: string;
  initials: string;
  color: string;
}

interface Props {
  agents: TypingAgent[];
}

// Shown in the message feed for agents we expect a reply from after a person's
// message (see lib/thinkingIndicator.ts for who qualifies). Without it the room
// sits silent while the agents work, which reads as "did it freeze?". Mirrors
// the agent bubble layout so it lands where the reply will.
export function TypingIndicator({ agents }: Props) {
  if (agents.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" aria-live="polite">
      {agents.map(agent => (
        <div key={`${agent.name}-typing`} className="flex gap-2 max-w-[min(640px,86%)]">
          <Avatar initials={agent.initials} color={agent.color} size="md" />
          <div className="min-w-0">
            <div className="text-ink-faint font-medium flex flex-wrap items-baseline gap-1.5 mb-1">
              <span className="text-[9px] font-semibold text-ink-muted">{agent.name}</span>
            </div>
            <div className="inline-flex items-center gap-1 rounded-t-[14px] rounded-bl-[4px] rounded-br-[14px] bg-surface-sunken px-3 py-2.5">
              <Dot delay={0} />
              <Dot delay={150} />
              <Dot delay={300} />
              <span className="sr-only">{agent.name} is thinking…</span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function Dot({ delay }: { delay: number }) {
  return (
    <span
      className="typing-dot h-1.5 w-1.5 rounded-full bg-ink-faint"
      style={{ animationDelay: `${delay}ms` }}
    />
  );
}
