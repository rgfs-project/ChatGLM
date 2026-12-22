import type { JSX, Ref } from 'react';
import { PanelLeft, Settings2, SquarePen } from 'lucide-react';
import type { ConversationSummaryDTO } from '@shared/types.js';
import { cancelIntentPrefetch, scheduleIntentPrefetch } from './resource.js';
import { dayGroup, type DayGroup } from './chatView.js';
import type { SessionUser } from './Auth.js';

export interface SidebarProps {
  ref: Ref<HTMLElement>;
  user: SessionUser;
  rail: boolean;
  drawer: boolean;
  conversations: ConversationSummaryDTO[];
  activeId: string | null;
  pending: boolean;
  error: string | null;
  onRetry: () => void;
  onToggle: () => void;
  onNewChat: () => void;
  onOpen: (id: string) => void;
  onSettings: () => void;
}

const GROUPS: DayGroup[] = ['Today', 'Yesterday', 'Earlier'];

export function Sidebar(props: SidebarProps): JSX.Element {
  const { conversations, activeId, rail, drawer, user } = props;
  const toggleLabel = rail ? 'Expand Sidebar' : 'Collapse Sidebar';
  const initial = user.username.slice(0, 1).toUpperCase();
  return (
    <aside className="sidebar" id="app-sidebar" aria-label="Sidebar" ref={props.ref}>
      <div className="sidebar-head">
        <span className="brand">ChatGLM</span>
        {/* The drawer closes by Escape or its backdrop. */}
        {!drawer && (
          <button className="icon-btn" aria-label={toggleLabel} onClick={props.onToggle}>
            <PanelLeft size={20} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="sidebar-body">
        <button className="new-chat-btn" aria-label="New Chat" onClick={props.onNewChat}>
          <SquarePen size={16} aria-hidden="true" />
          <span>New Chat</span>
        </button>
        <nav className="conversation-scroll" aria-label="Conversations">
          {GROUPS.map((group) => {
            const rows = conversations.filter((c) => dayGroup(c.updatedAt) === group);
            if (rows.length === 0) return null;
            return (
              <div key={group} className="conversation-group">
                <h2 className="sidebar-group">{group}</h2>
                <ul className="conversation-list">
                  {rows.map((c) => (
                    <li key={c.id}>
                      <button
                        className="convo-open"
                        data-focus-nav={c.id === conversations[0]?.id ? '' : undefined}
                        aria-current={c.id === activeId ? 'true' : undefined}
                        aria-label={c.malformed ? 'Corrupted conversation' : undefined}
                        onPointerEnter={(e) =>
                          scheduleIntentPrefetch(e.currentTarget, `/api/conversations/${c.id}`)
                        }
                        onPointerLeave={(e) => cancelIntentPrefetch(e.currentTarget)}
                        onClick={() => props.onOpen(c.id)}
                      >
                        <span className="convo-title">{c.malformed ? 'Corrupted' : c.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          {props.pending && conversations.length === 0 && <p className="sidebar-empty">Loading…</p>}
          {!props.pending && props.error !== null && (
            <div className="sidebar-empty">
              <p>{props.error}</p>
              <button className="btn" onClick={props.onRetry}>
                Try Again
              </button>
            </div>
          )}
          {!props.pending && props.error === null && conversations.length === 0 && (
            <p className="sidebar-empty">No chats yet</p>
          )}
        </nav>
      </div>
      <div className="sidebar-foot">
        <button
          className="user-chip"
          // The name carries the chip's visible text (WCAG 2.5.3).
          aria-label={`${user.username} Settings`}
          onClick={props.onSettings}
        >
          {/* CSS draws the initial, so it is not part of the visible name. */}
          <span className="avatar" aria-hidden="true" data-initial={initial} />
          <span className="user-name">{user.username}</span>
          <Settings2 className="user-gear" size={18} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
