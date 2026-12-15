import { CHAT_TOKENS as T } from "@/lib/chat/chatTheme";
import { chatHighlightCss } from "@/lib/chat/useChatSearch";
import { SESSIONS_HIGHLIGHT } from "@/lib/sessions/usePreviewOccurrences";

/**
 * The sessions layer's styles, scoped under `.sessions-root` as the chat's are
 * under `.chat-root`. The conversation column itself is the chat's own
 * (`CHAT_CSS`); only its frame and the layer around it are drawn here.
 */
export const SESSIONS_CSS = `
.sessions-root { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; background: rgba(6,7,8,.72); font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: ${T.ink}; }
.sessions-root *, .sessions-root *::before, .sessions-root *::after { box-sizing: border-box; }
.sessions-root button { font-family: inherit; }
.sessions-root .sx-modal { width: min(1320px, 100% - 48px); height: min(840px, 100% - 48px); display: flex; background: ${T.bg}; border: 1px solid ${T.lineStrong}; border-radius: 16px; box-shadow: 0 24px 80px rgba(0,0,0,.6); overflow: hidden; }

/* Projects */
.sessions-root .sx-projects { width: 214px; flex-shrink: 0; background: #121417; border-right: 1px solid ${T.line}; padding: 14px 8px; overflow-y: auto; scrollbar-width: none; }
.sessions-root .sx-projects h6 { margin: 2px 10px 8px; font-size: 11.5px; font-weight: 600; color: ${T.mute}; }
.sessions-root .sx-proj { display: flex; align-items: center; gap: 9px; width: 100%; padding: 6px 10px; border: 0; border-radius: 8px; background: transparent; color: #c4c4cb; font-size: 13px; text-align: left; cursor: pointer; }
.sessions-root .sx-proj:hover { background: #1d2024; }
.sessions-root .sx-proj.on { background: #262a30; color: #f4f4f5; }
.sessions-root .sx-proj .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sessions-root .sx-proj .n { margin-left: auto; font-size: 11.5px; color: #6f727a; font-variant-numeric: tabular-nums; }
.sessions-root .sx-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }

/* List */
.sessions-root .sx-side { width: 410px; flex-shrink: 0; display: flex; flex-direction: column; min-height: 0; background: ${T.card}; border-right: 1px solid ${T.line}; }
.sessions-root .sx-search { display: flex; align-items: center; gap: 9px; margin: 14px 14px 4px; padding: 0 12px; height: 40px; flex-shrink: 0; border: 1px solid ${T.lineStrong}; border-radius: 11px; background: ${T.raised}; }
.sessions-root .sx-search:focus-within { border-color: #6b4433; }
.sessions-root .sx-search .lucide { width: 16px; height: 16px; color: ${T.mute}; flex-shrink: 0; }
.sessions-root .sx-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: #f4f4f5; font: inherit; font-size: 14px; }
.sessions-root .sx-search input::placeholder { color: #6f727a; }
.sessions-root .sx-search .clear { display: grid; place-items: center; width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: ${T.mute}; cursor: pointer; }
.sessions-root .sx-search .clear:hover { background: #2b2f35; color: #d4d4d8; }
.sessions-root .sx-status { flex-shrink: 0; min-height: 22px; padding: 4px 16px 0; font-size: 11.5px; color: #6f727a; }
.sessions-root .sx-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 12px 14px; scrollbar-width: thin; scrollbar-color: ${T.lineStrong} transparent; }
.sessions-root .sx-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: baseline; gap: 8px; padding: 10px 4px 8px; background: ${T.card}; font-size: 11.5px; font-weight: 600; color: ${T.mute}; }
.sessions-root .sx-head .n { font-weight: 400; color: #5d6068; }
.sessions-root .sx-empty { padding: 28px 12px; text-align: center; font-size: 13px; color: #6f727a; }
.sessions-root .sx-sentinel { height: 1px; }

/* Cards */
.sessions-root .sx-card { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; padding: 13px 14px 12px; border: 1px solid ${T.line}; border-radius: 14px; background: linear-gradient(180deg, #1e2125, #1a1c20); cursor: pointer; transition: border-color .15s; outline: none; }
.sessions-root .sx-card:hover { border-color: #3a3e45; }
.sessions-root .sx-card:focus-visible { border-color: #464a51; }
.sessions-root .sx-card.on { border-color: rgba(226,134,95,.6); box-shadow: 0 0 0 1px rgba(226,134,95,.22), 0 14px 34px -14px rgba(226,134,95,.35); }
.sessions-root .sx-card .top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sessions-root .sx-card .chip { display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 9px 0 8px; border: 1px solid ${T.lineStrong}; border-radius: 999px; font-size: 11.5px; color: #c4c4cb; max-width: 70%; overflow: hidden; white-space: nowrap; }
.sessions-root .sx-card .chip span:last-child { overflow: hidden; text-overflow: ellipsis; }
.sessions-root .sx-card .live { font-size: 11.5px; color: #4ade80; white-space: nowrap; }
.sessions-root .sx-card .when { margin-left: auto; font-size: 11.5px; color: #6f727a; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sessions-root .sx-card .ttl { font-size: 15px; font-weight: 600; line-height: 1.35; color: #f4f4f5; letter-spacing: -0.005em; overflow-wrap: anywhere; }
.sessions-root .sx-card .ttl.prompt { font-style: italic; font-weight: 500; color: #d4d4d8; }
.sessions-root .sx-card mark { background: rgba(226,134,95,.24); color: #ffd9c7; border-radius: 4px; padding: 0 2px; }
.sessions-root .bub { font-size: 12.5px; line-height: 1.5; }
.sessions-root .bub.user { align-self: flex-end; max-width: 92%; padding: 6px 11px; border: 1px solid #1f9f50; border-radius: 10px; background: linear-gradient(rgb(25,36,40), rgb(21,31,34)); color: #d4d4d8; overflow-wrap: anywhere; }
.sessions-root .bub.user .tx { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sessions-root .bub.claude { display: flex; gap: 8px; color: #a9adb6; overflow-wrap: anywhere; }
.sessions-root .bub.claude .star { color: #9d6ef0; font-size: 13px; line-height: 1.45; flex-shrink: 0; }
.sessions-root .bub.claude .tx { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sessions-root .bub mark { background: rgba(250,204,21,.3); color: #fff8dc; border-radius: 3px; padding: 0 1px; }
.sessions-root .sx-card .foot { display: flex; align-items: center; gap: 10px; font-size: 11.5px; color: ${T.mute}; white-space: nowrap; }

/* The ruler: one dot per message found, at its place in the conversation */
.sessions-root .spark { position: relative; flex: 1; height: 3px; border-radius: 3px; background: ${T.line}; }
.sessions-root .spark .dot { position: absolute; top: -5px; width: 13px; height: 13px; margin-left: -6.5px; padding: 0; border: 0; background: transparent; cursor: pointer; }
.sessions-root .spark .dot::before { content: ""; position: absolute; left: 3px; top: 3px; width: 7px; height: 7px; border-radius: 50%; background: ${T.accent}; box-shadow: 0 0 0 2px #1c1e22; transition: transform .1s; }
.sessions-root .spark .dot:hover::before, .sessions-root .spark .dot:focus-visible::before { transform: scale(1.35); }
.sessions-root .sx-tip { position: fixed; z-index: 60; width: 320px; padding: 9px 12px 10px; overflow: hidden; border: 1px solid ${T.lineStrong}; border-radius: 12px; background: ${T.raised}; box-shadow: 0 14px 40px rgba(0,0,0,.55); pointer-events: none; white-space: normal; }
.sessions-root .sx-tip::after { content: ""; position: absolute; left: var(--arrow, 50%); bottom: -5px; width: 8px; height: 8px; margin-left: -4px; border-right: 1px solid ${T.lineStrong}; border-bottom: 1px solid ${T.lineStrong}; background: ${T.raised}; rotate: 45deg; }
.sessions-root .sx-tip .who { display: block; margin-bottom: 4px; font-size: 11px; color: #858790; }
.sessions-root .sx-tip .who.claude { color: #9d6ef0; }
.sessions-root .sx-tip .tx { font-size: 12.5px; line-height: 1.5; color: #d4d4d8; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 9; -webkit-box-orient: vertical; overflow: hidden; }
.sessions-root .sx-tip mark { background: rgba(250,204,21,.3); color: #fff8dc; border-radius: 3px; padding: 0 1px; }

/* Preview */
.sessions-root .sx-main { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; }
.sessions-root .sx-ph { display: flex; align-items: center; gap: 14px; padding: 16px 22px 14px; border-bottom: 1px solid ${T.line}; }
.sessions-root .sx-ph .ti { flex: 1; min-width: 0; }
.sessions-root .sx-ph h2 { margin: 0; font-family: "Instrument Serif", Georgia, serif; font-weight: 400; font-size: 27px; line-height: 1.15; color: #f4f4f5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sessions-root .sx-ph .meta { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 3px; overflow: hidden; font-size: 12.5px; color: ${T.mute}; }
.sessions-root .sx-ph .meta > * { white-space: nowrap; }
.sessions-root .sx-ph .meta .where { overflow: hidden; text-overflow: ellipsis; }
.sessions-root .sx-occ { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; height: 34px; padding: 0 4px 0 12px; border: 1px solid #4a3f22; border-radius: 10px; background: #221f17; color: #e9d28a; font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sessions-root .sx-occ .of { margin-right: 6px; }
.sessions-root .sx-occ button { display: grid; place-items: center; width: 26px; height: 26px; border: 0; border-radius: 7px; background: transparent; color: #e9d28a; cursor: pointer; }
.sessions-root .sx-occ button:hover:not(:disabled) { background: #2f2a1d; }
.sessions-root .sx-occ button:disabled { opacity: .4; cursor: default; }
.sessions-root .sx-occ .lucide { width: 15px; height: 15px; }
.sessions-root .sx-go { display: inline-flex; align-items: center; gap: 7px; flex-shrink: 0; height: 34px; padding: 0 14px; border: 0; border-radius: 10px; background: ${T.accent}; color: ${T.accentInk}; font-size: 13px; font-weight: 600; white-space: nowrap; cursor: pointer; }
.sessions-root .sx-go:hover { filter: brightness(1.06); }
.sessions-root .sx-go .lucide { width: 14px; height: 14px; }
.sessions-root .sx-close { display: grid; place-items: center; flex-shrink: 0; width: 34px; height: 34px; border: 1px solid ${T.lineStrong}; border-radius: 10px; background: transparent; color: #a1a1aa; cursor: pointer; }
.sessions-root .sx-close:hover { background: #25282c; color: #e4e4e7; }
.sessions-root .sx-main > .sx-close { position: absolute; top: 16px; right: 22px; }
.sessions-root .sx-conv { position: relative; flex: 1; min-height: 0; }
.sessions-root .sx-note { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; text-align: center; font-size: 13.5px; color: #6f727a; }
.sessions-root .sx-strip { position: absolute; top: 0; right: 0; bottom: 0; width: 12px; z-index: 3; pointer-events: none; }
.sessions-root .sx-strip button { position: absolute; right: 0; width: 12px; height: 9px; margin-top: -4px; padding: 0; border: 0; background: transparent; cursor: pointer; pointer-events: auto; }
.sessions-root .sx-strip button::before { content: ""; position: absolute; right: 2px; top: 3px; width: 6px; height: 3px; border-radius: 2px; background: rgba(250,204,21,.55); }
.sessions-root .sx-strip button:hover::before { background: #facc15; }
.sessions-root .sx-strip button.cur::before { top: 2.5px; height: 4px; background: ${T.accent}; }

${chatHighlightCss(SESSIONS_HIGHLIGHT)}
`;
