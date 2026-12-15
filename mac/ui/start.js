// Checks that pc1 answers, then opens its client page. Otherwise says so and
// tries again every 10 s, or at once with the button.

/** pc1's client page, served by Arkadia's remote server through Tailscale. */
const PAGE = "https://pc1.tailc880c9.ts.net/client.html";
const RETRY_S = 10;
const PROBE_TIMEOUT_MS = 8000;
// A navigation that fails leaves this page in place (WebKit keeps the
// current page): past this delay, the attempt counts as failed.
const NAVIGATION_TIMEOUT_MS = 20000;

let attempt = 0;
let timer = 0;

/** Whether pc1's server answers at all (any HTTP status counts). */
async function reachable() {
  try {
    // no-cors: the answer stays opaque, but only a network failure throws.
    await fetch(PAGE, {
      mode: "no-cors",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return true;
  } catch {
    return false;
  }
}

function show(state) {
  document.getElementById("connecting").hidden = state !== "connecting";
  document.getElementById("down").hidden = state !== "down";
}

async function connect() {
  clearTimeout(timer);
  const id = ++attempt;
  show("connecting");
  const up = await reachable();
  // A newer attempt (the button) took over meanwhile.
  if (id !== attempt) return;
  if (!up) return down(id);
  location.replace(PAGE);
  timer = setTimeout(() => down(id), NAVIGATION_TIMEOUT_MS);
}

function down(id) {
  if (id !== attempt) return;
  show("down");
  let left = RETRY_S;
  const next = document.getElementById("next");
  const tick = () => {
    if (id !== attempt) return;
    if (left <= 0) {
      connect();
      return;
    }
    next.textContent = `Nouvel essai dans ${left} s`;
    left -= 1;
    timer = setTimeout(tick, 1000);
  };
  tick();
}

// A file or link dropped here would replace this page.
for (const type of ["dragover", "drop"]) {
  addEventListener(type, (event) => event.preventDefault());
}

document.getElementById("retry").addEventListener("click", () => connect());
connect();
