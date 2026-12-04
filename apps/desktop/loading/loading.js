// Shows that the app is starting, or why it could not. The desktop shell passes an error as JSON
// in the URL fragment (`#error=…`); this page has no other way to talk to the shell.
function render() {
  const raw = new URLSearchParams(location.hash.slice(1)).get("error");
  const starting = document.getElementById("starting");
  const error = document.getElementById("error");
  if (!raw) {
    starting.hidden = false;
    error.hidden = true;
    return;
  }
  let e;
  try {
    e = JSON.parse(raw);
  } catch {
    e = { title: "The app could not start", detail: raw };
  }
  document.getElementById("error-title").textContent = e.title ?? "The app could not start";
  document.getElementById("error-detail").textContent = e.detail ?? "";
  const log = document.getElementById("error-log");
  log.hidden = !e.log;
  document.getElementById("error-log-path").textContent = e.log ?? "";
  const tail = document.getElementById("error-tail");
  tail.hidden = !e.tail;
  tail.textContent = e.tail ?? "";
  starting.hidden = true;
  error.hidden = false;
}

window.addEventListener("hashchange", render);
render();
