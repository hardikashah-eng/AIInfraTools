// The AIInfraTools side menu: a tab on the left edge of every browser tool on the Pages site that opens a panel
// linking the tools to each other. scripts/build-site.mjs inlines it into each tool page as it assembles the site, so
// the tools' own dist/ pages stay standalone. It lives in a shadow root, so neither page's styles reach the other.
(() => {
  const me = document.currentScript, root = me?.dataset.root ?? '../', current = me?.dataset.current ?? '';
  const TOOLS = [
    { id: 'studio', href: 'studio/', name: 'Intelligence Studio', what: 'What needs a person in the fleet, where it is, and the evidence' },
    { id: 'decide', href: 'studio/decide/', name: 'Decide', what: 'Which chips for one workload across vendors: cost, latency headroom, what you can see' },
    { id: 'sizer', href: 'sizer/', name: 'Inference Sizer', what: 'GPUs and layout to serve a model at TTFT and TPOT targets' },
    { id: 'fit', href: 'sizer/#fit', name: 'What fits', what: 'Which models fit on the GPUs you have, and the load each carries' },
    { id: 'fleetscope', href: 'fleetscope/', name: 'FleetScope', what: 'Replay traffic on a modelled hybrid fleet; what-ifs' },
    { id: 'pathdoctor', href: 'pathdoctor/', name: 'Hybrid Path Doctor', what: 'Why a cross-site request was slow or out of policy' },
    { id: 'infrascry', href: 'infrascry/', name: 'Infrascry', what: 'Query your fleet: GPUs, pods, serving, cost, one read-only language' },
    { id: 'deploy', href: 'deploy/', name: 'Deploy', what: 'Install the services on a cluster, a cloud or one machine: the exact commands' },
  ];
  const active = id => id === current && (current !== 'sizer' || location.hash !== '#fit') || (id === 'fit' && current === 'sizer' && location.hash === '#fit');

  const host = document.createElement('div');
  host.id = 'aiinfra-tools-menu';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { --ink:#16181d; --muted:#5b616e; --line:#e3e5ea; --card:#fff; --accent:#2457d6; --chip:#eef2fc;
      font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); }
    @media (prefers-color-scheme: dark) { .wrap { --ink:#e9eaee; --muted:#a0a6b3; --line:#2b2f38; --card:#181b21; --accent:#7ea2ff; --chip:#1d2433; } }
    .tab { position: fixed; left: 0; top: 50%; transform: translateY(-50%); z-index: 2147483000; writing-mode: vertical-rl;
      rotate: 180deg; padding: 10px 4px; border: 1px solid var(--line); border-left: 0; border-radius: 8px 0 0 8px;
      background: var(--card); color: var(--ink); font: 600 11px/1 system-ui, sans-serif; letter-spacing: .04em; cursor: pointer;
      box-shadow: 0 2px 10px rgba(0,0,0,.12); opacity: .75; }
    .tab:hover, .tab:focus-visible { opacity: 1; outline: 2px solid var(--accent); outline-offset: 1px; }
    .scrim { position: fixed; inset: 0; z-index: 2147483001; background: rgba(0,0,0,.25); }
    nav { position: fixed; top: 0; bottom: 0; left: 0; width: min(320px, 88vw); z-index: 2147483002; background: var(--card);
      border-right: 1px solid var(--line); box-shadow: 4px 0 24px rgba(0,0,0,.18); padding: 18px 16px; overflow-y: auto;
      display: flex; flex-direction: column; gap: 6px; }
    [hidden] { display: none !important; }
    .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
    .head b { font-size: 15px; }
    .close { border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 6px; padding: 2px 9px; font-size: 16px; cursor: pointer; }
    a { display: block; color: var(--ink); text-decoration: none; border: 1px solid transparent; border-radius: 8px; padding: 9px 10px; }
    a:hover, a:focus-visible { border-color: var(--line); background: var(--chip); outline: none; }
    a[aria-current="page"] { border-color: var(--accent); }
    a span { display: block; color: var(--muted); font-size: 12.5px; }
    .foot { margin-top: auto; padding-top: 12px; border-top: 1px solid var(--line); display: flex; gap: 14px; }
    .foot a { display: inline; padding: 0; border: 0; color: var(--accent); background: none; }
    @media print { .wrap { display: none; } }
  </style>
  <div class="wrap">
    <button class="tab" type="button" aria-expanded="false" aria-controls="menu">AIInfraTools</button>
    <div class="scrim" hidden></div>
    <nav id="menu" aria-label="AIInfraTools" hidden>
      <div class="head"><b>AIInfraTools</b><button class="close" type="button" aria-label="Close menu">×</button></div>
      <div class="list"></div>
      <div class="foot"><a href="${root}">All tools</a><a href="https://github.com/hardikashah-eng/AIInfraTools">GitHub</a></div>
    </nav>
  </div>`;
  const $ = s => shadow.querySelector(s), tab = $('.tab'), nav = $('nav'), scrim = $('.scrim');
  for (const t of TOOLS) {
    const a = document.createElement('a');
    a.href = root + t.href;
    a.append(t.name, Object.assign(document.createElement('span'), { textContent: t.what }));
    a.dataset.id = t.id;
    $('.list').append(a);
  }
  const mark = () => shadow.querySelectorAll('.list a').forEach(a => (active(a.dataset.id) ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  const open = on => {
    nav.hidden = scrim.hidden = !on; tab.setAttribute('aria-expanded', String(on));
    if (on) { mark(); (shadow.querySelector('.list a[aria-current]') ?? shadow.querySelector('.list a')).focus(); } else tab.focus();
  };
  tab.addEventListener('click', () => open(nav.hidden));
  scrim.addEventListener('click', () => open(false));
  $('.close').addEventListener('click', () => open(false));
  // a link to another view of this same page (sizer/ ↔ sizer/#fit) changes only the hash: close the panel
  shadow.querySelectorAll('.list a').forEach(a => a.addEventListener('click', () => { if (!nav.hidden) setTimeout(() => open(false), 0); }));
  shadow.addEventListener('keydown', e => { if (e.key === 'Escape' && !nav.hidden) { e.stopPropagation(); open(false); } });
  mark();
  window.addEventListener('hashchange', mark);
  document.body.append(host);
})();
