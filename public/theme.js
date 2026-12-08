// Applies the saved light/dark choice before the page paints (a file, not inline, so the page can forbid inline scripts).
try { const t = localStorage.getItem('theme'); if (t) document.documentElement.dataset.theme = t; } catch {}
