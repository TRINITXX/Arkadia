// Styling for the modern conversation view, on top of `CONVERSATION_CSS`
// (typography). Ligatures off in tool bodies so code reads literally (`=>`
// stays `=>`, not `⇒`).
export const MODERN_CSS = `
.modern-msg { position: relative; padding: 7px 12px 8px; border: 1px solid; border-left-width: 2px; border-radius: 10px; }
.modern-msg-head { display: flex; align-items: center; gap: 6px; min-height: 18px; }
.modern-msg-head .role-ico { display: flex; flex-shrink: 0; }
.modern-msg-head .role-lbl { font-size: 10.5px; font-weight: 650; letter-spacing: .07em; text-transform: uppercase; }
/* When the message was sent, right of the role label: dim enough to read as
   metadata, never competing with the prose. */
.modern-msg-head .role-time { font-size: 10px; color: #6f6f78; font-variant-numeric: tabular-nums; flex-shrink: 0; }
.modern-msg-body { margin-top: 4px; }

.modern-tool { border: 1px solid rgba(56,189,248,0.35); border-radius: 9px; overflow: hidden; background: rgba(56,189,248,0.04); }
.modern-tool-head { display: flex; align-items: center; gap: 8px; padding: 6px 10px; font-family: ui-monospace, "JetBrains Mono", monospace; font-variant-ligatures: none; font-size: 12px; cursor: pointer; user-select: none; }
.modern-tool-head .ico { display: flex; color: #38bdf8; flex-shrink: 0; }
.modern-tool-head .name { color: #7dd3fc; font-weight: 600; }
.modern-tool-head .arg { color: #c9c9d2; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.modern-tool-head .stat { color: #8a9099; font-size: 10.5px; flex-shrink: 0; }
.modern-tool-head .chev { display: flex; margin-left: auto; color: #6f6f78; flex-shrink: 0; transition: transform .14s ease-out; }
.modern-tool-head .chev.open { transform: rotate(90deg); }
/* Expand/collapse without JS measurement: grid rows 0fr -> 1fr animates to auto
   height. Deliberately layout-animating (§perf) — kept very short (140ms) and
   the body is text capped at 6k chars, so the cost is bounded. */
.modern-tool-bodywrap { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .14s ease-out; }
.modern-tool-bodywrap.open { grid-template-rows: 1fr; }
.modern-tool-bodywrap > .modern-tool-body { min-height: 0; overflow: hidden; }
.modern-tool-body { border-top: 1px solid rgba(56,189,248,0.18); padding: 8px 10px; font-family: ui-monospace, "JetBrains Mono", monospace; font-variant-ligatures: none; font-size: 11.5px; line-height: 1.55; background: rgba(0,0,0,0.25); overflow-x: auto; }
.modern-tool-body pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
.modern-code { margin: 0; white-space: pre-wrap; word-break: break-word; color: #c9c9d2; }
.modern-code .p { color: #7ee787; }
.modern-diff .dl, .modern-diff .al { white-space: pre-wrap; word-break: break-word; padding: 0 3px; border-radius: 2px; }
.modern-diff .dl { color: #fca5a5; background: rgba(248,113,113,0.10); }
.modern-diff .al { color: #86efac; background: rgba(134,239,172,0.10); }
.modern-diff .cl { color: #6b7280; white-space: pre-wrap; word-break: break-word; padding: 0 3px; }
.modern-params { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; }
.modern-params .k { color: #7dd3fc; }
.modern-params .v { color: #c9c9d2; white-space: pre-wrap; word-break: break-word; }
.modern-tool-out { border-top: 1px solid rgba(255,255,255,0.08); }
.modern-tool-out .lbl { display: block; color: #6f6f78; font-size: 9px; letter-spacing: .05em; text-transform: uppercase; margin-bottom: 4px; }
.modern-empty { display: flex; flex: 1; align-items: center; justify-content: center; padding: 0 1.5rem; text-align: center; font-size: 12px; color: #6b6b72; }
.modern-scroll::-webkit-scrollbar { width: 11px; height: 11px; }
.modern-scroll::-webkit-scrollbar-track { background: transparent; }
.modern-scroll::-webkit-scrollbar-thumb { background-color: rgba(255,255,255,0.14); border: 3px solid transparent; border-radius: 8px; background-clip: padding-box; }
.modern-scroll::-webkit-scrollbar-thumb:hover { background-color: rgba(255,255,255,0.26); }

/* Working indicator: conic ring spinner (linear — it's a spinner) + subtle
   gradient hairline on top. */
.modern-working { position: relative; flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 7px 14px; border-top: 1px solid rgba(255,255,255,0.08); font-size: 12px; color: #c9c9d2; }
.modern-working::before { content: ""; position: absolute; top: -1px; left: 0; right: 0; height: 1px; background: linear-gradient(90deg, transparent, rgba(56,189,248,.35), transparent); }
.modern-working .spin { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; background: conic-gradient(from 0deg, transparent 40%, #38bdf8); -webkit-mask: radial-gradient(farthest-side, transparent 55%, #000 60%); mask: radial-gradient(farthest-side, transparent 55%, #000 60%); animation: modern-spin .9s linear infinite; }
.modern-working .tool-ico { display: flex; color: #38bdf8; }
.modern-working.waiting::before { background: linear-gradient(90deg, transparent, rgba(245,179,1,.35), transparent); }
.modern-working.waiting .dot { width: 8px; height: 8px; border-radius: 50%; background: #f5b301; flex-shrink: 0; }
@keyframes modern-spin { to { transform: rotate(360deg); } }

.modern-msg .modern-copy { display: flex; align-items: center; justify-content: center; width: 20px; height: 20px; margin-left: auto; border-radius: 6px; color: #8a8a93; opacity: 0; transition: opacity .12s; cursor: pointer; flex-shrink: 0; }
.modern-msg:hover .modern-copy { opacity: 1; }
.modern-msg .modern-copy:hover { color: #e8e8ee; background: rgba(255,255,255,0.08); }
/* Fenced code blocks get their own copy button, bottom-right. The wrapper (not
   the <pre>) is the positioning context so the button doesn't ride along when
   the code scrolls horizontally. */
.modern-codeblock { position: relative; margin: 0 0 10px; }
.modern-codeblock pre { margin: 0; }
.modern-code-copy { position: absolute; bottom: 6px; right: 6px; display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 6px; color: #8a8a93; background: rgba(20,20,24,0.88); border: 1px solid rgba(255,255,255,0.1); opacity: 0; transition: opacity .12s; cursor: pointer; }
.modern-codeblock:hover .modern-code-copy { opacity: 1; }
.modern-code-copy:hover { color: #e8e8ee; background: rgba(0,0,0,0.6); }
.modern-code-copy.copied { opacity: 1; color: #86efac; border-color: rgba(134,239,172,0.4); }

/* Off-screen blocks skip layout/paint entirely (their height is estimated),
   so a huge conversation costs only what's visible. */
.modern-block { content-visibility: auto; contain-intrinsic-size: auto 90px; }
/* The block outline marks WHICH messages hold matches — readable while
   scrolling, when a few coloured letters are not. The ranges below mark the
   words themselves. Both are wanted; they answer different questions. */
.modern-match { outline: 1.5px solid rgba(250,204,21,0.4); outline-offset: -1px; }
.modern-match-current { outline: 2px solid #facc15; outline-offset: -1px; }
/* Painted through CSS.highlights, so the markdown and the syntax colouring
   underneath are left completely untouched. Only a handful of properties are
   allowed on ::highlight(); background and color are among them. */
::highlight(arkadia-match) { background: rgba(250,204,21,0.32); color: #fff8dc; }
::highlight(arkadia-match-current) { background: #facc15; color: #1c1917; }
.modern-search { position: absolute; top: 8px; left: 8px; right: 44px; z-index: 25; display: flex; align-items: center; gap: 3px; padding: 4px 6px; border-radius: 9px; background: #16161a; border: 1px solid rgba(255,255,255,0.14); box-shadow: 0 6px 20px rgba(0,0,0,.5); }
.modern-search input { flex: 1; min-width: 0; background: transparent; border: none; outline: none; color: #e8e8ee; font-size: 12.5px; }
.modern-search .count { font-size: 11px; color: #8a8a93; padding: 0 4px; white-space: nowrap; }
.modern-search button { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 5px; color: #a6a6ae; flex-shrink: 0; }
.modern-search button:hover { background: rgba(255,255,255,0.08); color: #e8e8ee; }

/* Image thumbnails: fixed-height placeholder so pinned-to-bottom autoscroll
   doesn't jump when the real image lands. */
.modern-thumbs { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.modern-thumb { max-height: 240px; max-width: 100%; border-radius: 8px; border: 1px solid rgba(255,255,255,0.1); cursor: zoom-in; display: block; }
/* A path mentioned in prose, rendered as the image itself: caption (the file
   name, click to expand the full path) above a bounded thumbnail. Inline-level
   elements only — this lives inside a <p>/<li>. */
.modern-inline-img { display: inline-block; max-width: 100%; margin: 4px 0 6px; vertical-align: top; }
/* Zero width keeps the file name out of the shrink-to-fit width (the image
   sets it, not the caption); the 100% minimum then stretches it back. */
.modern-inline-img .cap { display: block; width: 0; min-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, "JetBrains Mono", monospace; font-size: 10px; color: #8a8a93; cursor: pointer; }
.modern-inline-img .cap:hover { color: #c9c9d2; text-decoration: underline; text-underline-offset: 2px; }
.modern-inline-img img { display: block; margin-top: 3px; max-height: 170px; max-width: 100%; border-radius: 8px; border: 1px solid rgba(255,255,255,0.1); cursor: zoom-in; }
/* Before the bytes land (or when the file is gone): the path, as written. */
.modern-inline-pending { word-break: break-all; }

/* A run of image mentions (a list of captures, stacked paragraphs) laid out as
   one wrapping strip: a dozen screenshots then cost a few rows, not a dozen
   screens of scrolling. */
.modern-gallery { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 10px; margin: 6px 0 10px; padding: 0; list-style: none; }
.modern-gallery-cell { flex: 0 0 auto; max-width: 220px; margin: 0; font-size: 10.5px; line-height: 1.45; color: #9a9aa2; }
/* In a strip the cell is only as wide as its thumbnail, so the file name wraps
   over two lines instead of being cut after four characters, and whatever the
   sentence added about that capture sits under it rather than beside it. */
.modern-gallery-cell .modern-inline-img { display: block; margin: 0; }
.modern-gallery-cell .modern-inline-img img { max-height: 150px; }
.modern-gallery-cell .cap { white-space: normal; word-break: break-all; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
/* A video path, shown as a still of itself: play mark, file name and length
   in a band over the picture. Inline-level, like the images above. Nothing to
   select: a drag over the name would end in the click that plays it. */
.modern-video { position: relative; display: inline-block; vertical-align: top; max-width: 100%; margin: 4px 0 6px; overflow: hidden; border-radius: 8px; border: 1px solid rgba(255,255,255,0.1); cursor: pointer; user-select: none; }
.modern-video img { display: block; max-height: 170px; max-width: 100%; }
.modern-video .blank { display: flex; align-items: center; justify-content: center; height: 170px; aspect-ratio: 16 / 9; max-width: 100%; background: #26262e; color: #5f5f68; }
.modern-video .band { position: absolute; left: 0; right: 0; bottom: 0; display: flex; align-items: center; gap: 6px; padding: 18px 8px 5px; background: linear-gradient(transparent, rgba(0,0,0,0.82)); color: #fff; font-size: 11px; line-height: 1.3; transition: background .12s; }
.modern-video:hover .band { background: linear-gradient(transparent, rgba(0,0,0,0.95)); }
.modern-video .band svg { flex-shrink: 0; }
.modern-video .band .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, "JetBrains Mono", monospace; font-size: 10.5px; }
.modern-video .band small { flex-shrink: 0; margin-left: auto; padding-left: 4px; font-size: 11px; font-variant-numeric: tabular-nums; }
.modern-gallery-cell .modern-video { margin: 0; }
.modern-gallery-cell .modern-video img { max-height: 150px; }
.modern-gallery-cell .modern-video .blank { height: 150px; }
.modern-thumbs .modern-video { margin: 0; }
.modern-thumbs .modern-video img { max-height: 240px; }
.modern-thumb-ph { display: flex; align-items: center; justify-content: center; width: 160px; height: 120px; border: 1px dashed rgba(255,255,255,0.16); border-radius: 8px; color: #6f6f78; }

/* Entrance for blocks appended live (never on initial load). transform +
   opacity only. */
@keyframes modern-enter { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.modern-enter { animation: modern-enter .18s cubic-bezier(0.23, 1, 0.32, 1) both; }

/* Mermaid diagrams: bounded height in the thread, click to zoom. */
.modern-mermaid { max-height: 320px; overflow: hidden; cursor: zoom-in; margin: 0 0 10px; padding: 10px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 9px; display: flex; justify-content: center; }
.modern-mermaid svg { max-width: 100%; height: auto; }
.modern-mermaid-err { font-size: 10.5px; color: #8a9099; font-style: italic; margin: -6px 0 10px; }

/* Clickable file paths: inline-code look, link affordance on hover. */
.modern-path { cursor: pointer; }
.modern-path:hover { color: #7dd3fc; text-decoration: underline; text-underline-offset: 2px; }
.modern-path .ext-ico { display: inline-flex; margin-left: 3px; vertical-align: -1px; opacity: 0.7; }

@media (prefers-reduced-motion: reduce) {
  .modern-enter { animation-duration: .01ms; }
  .modern-tool-bodywrap, .modern-tool-head .chev { transition: none; }
  .modern-working .spin { animation-duration: 2s; }
}
`;

// Hand-rolled highlight.js theme aligned with the house palette (CLAUDE_TINT
// purple family for keywords, USER_TINT green family for strings) instead of
// importing a stock theme wholesale.
export const HLJS_CSS = `
.reading-md pre code.hljs { background: none; padding: 0; }
.hljs { color: #c9c9d2; }
.hljs-keyword, .hljs-literal, .hljs-selector-tag, .hljs-type { color: #c084fc; }
.hljs-string, .hljs-regexp, .hljs-addition { color: #86efac; }
.hljs-title, .hljs-title.function_, .hljs-title.class_, .hljs-section { color: #7dd3fc; }
.hljs-attr, .hljs-attribute, .hljs-variable, .hljs-template-variable, .hljs-selector-attr, .hljs-selector-class, .hljs-selector-id { color: #93c5fd; }
.hljs-number, .hljs-symbol, .hljs-bullet, .hljs-link, .hljs-meta { color: #fbbf24; }
.hljs-comment, .hljs-quote, .hljs-deletion { color: #6b7280; font-style: italic; }
.hljs-doctag, .hljs-formula, .hljs-name { color: #f0abfc; }
.hljs-built_in, .hljs-builtin-name { color: #5eead4; }
.hljs-emphasis { font-style: italic; }
.hljs-strong { font-weight: 650; }
`;

// The lightbox ships its own styles: it also opens from the terminal, where
// the modern view (and so MODERN_CSS) may not be mounted.
export const LIGHTBOX_CSS = `
.modern-lightbox { position: fixed; inset: 0; z-index: 50; display: flex; flex-direction: column; align-items: center; justify-content: center; background: rgba(0,0,0,0.6); backdrop-filter: blur(4px); cursor: zoom-out; animation: lb-fade .16s ease-out both; }
.modern-lightbox img { max-width: 92vw; max-height: calc(92vh - var(--lb-cap, 0px)); border-radius: 10px; box-shadow: 0 12px 48px rgba(0,0,0,.6); animation: lb-pop .18s cubic-bezier(0.23, 1, 0.32, 1) both; }
.modern-lightbox .svgbox { max-width: 92vw; max-height: 92vh; overflow: auto; background: #16161a; border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; padding: 18px; animation: lb-pop .18s cubic-bezier(0.23, 1, 0.32, 1) both; }
.modern-lightbox .svgbox svg { max-width: none; }
.modern-lightbox video { max-width: 92vw; max-height: calc(92vh - var(--lb-cap, 0px)); border-radius: 10px; background: #000; box-shadow: 0 12px 48px rgba(0,0,0,.6); cursor: auto; animation: lb-pop .18s cubic-bezier(0.23, 1, 0.32, 1) both; }
.modern-lightbox { overflow: hidden; touch-action: none; user-select: none; }
.modern-lightbox .lb-zoom { display: flex; align-items: center; justify-content: center; transform-origin: center; }
.modern-lightbox .lb-cap { flex: none; box-sizing: border-box; max-width: min(92vw, 860px); padding-bottom: 12px; text-align: center; cursor: auto; user-select: text; text-shadow: 0 1px 3px rgba(0,0,0,.7); }
.modern-lightbox .lb-cap .txt { font-size: 14px; line-height: 1.45; color: #ececf1; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.modern-lightbox .lb-cap .path { margin-top: 3px; font-family: ui-monospace, "JetBrains Mono", monospace; font-size: 11.5px; color: #a1a1aa; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.modern-lightbox .lb-cap .path.open { white-space: normal; overflow-wrap: anywhere; }
.modern-lightbox .lb-cap .path:hover { color: #e4e4ea; text-decoration: underline; text-underline-offset: 2px; }
.modern-lightbox .lb-cap .count { margin-top: 3px; font-size: 12px; color: #a1a1aa; font-variant-numeric: tabular-nums; }
.modern-lightbox .lb-note { flex: none; max-width: min(92vw, 520px); margin-top: 12px; text-align: center; font-size: 13px; color: #e4e4ea; cursor: auto; text-shadow: 0 1px 3px rgba(0,0,0,.7); }
.modern-lightbox .lb-nav { position: absolute; top: 50%; transform: translateY(-50%); display: flex; align-items: center; justify-content: center; width: 42px; height: 42px; border-radius: 50%; color: #e8e8ee; background: rgba(20,20,24,0.72); border: 1px solid rgba(255,255,255,0.14); cursor: pointer; transition: background .12s; }
.modern-lightbox .lb-nav:hover { background: rgba(40,40,48,0.9); }
.modern-lightbox .lb-nav.prev { left: 18px; }
.modern-lightbox .lb-nav.next { right: 18px; }
@keyframes lb-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes lb-pop { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  .modern-lightbox, .modern-lightbox img, .modern-lightbox video, .modern-lightbox .svgbox { animation-duration: .01ms; }
}
`;
