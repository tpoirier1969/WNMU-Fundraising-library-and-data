(() => {
  'use strict';
  const placeholder = document.querySelector('[data-standalone-navigation]');
  if (!placeholder) return;
  const active = String(placeholder.dataset.active || '').trim();
  const report = new URL(window.location.href).searchParams.get('report');
  const dataActive = active === 'reports' && report === 'preflight';
  const premiumActive = active === 'premium' || active === 'premium-report';
  const shell = document.createElement('div');
  shell.className = 'standalone-nav-shell';
  const nav = document.createElement('nav');
  nav.className = 'standalone-nav';
  nav.setAttribute('aria-label', 'WNMU Pledge navigation');
  const row = document.createElement('div');
  row.className = 'standalone-nav-row';
  const sub = document.createElement('div');
  sub.className = 'standalone-nav-subrow';
  function addLink(parent, label, href, selected = false, current = selected) {
    const link = document.createElement('a');
    link.className = 'standalone-nav-link';
    link.href = href;
    link.textContent = label;
    if (selected) link.classList.add('is-active');
    if (current) link.setAttribute('aria-current', 'page');
    parent.appendChild(link);
  }
  addLink(row, 'WNMU HOME', 'https://tpoirier1969.github.io/WNMU-Home/');
  addLink(row, 'Program Library', './?workspace=library');
  addLink(row, 'Fundraiser Scheduler', './?workspace=scheduling');
  addLink(row, 'Analytics', './?workspace=performance', !dataActive, false);
  addLink(row, 'Data Management', './?workspace=imports', dataActive, false);
  if (dataActive) {
    addLink(sub, 'Pledge Report Imports', './?workspace=imports');
    addLink(sub, 'Data Health', 'reports.html?report=preflight', true);
    addLink(sub, 'Premium Data', 'premium-analytics.html?view=data');
  } else {
    addLink(sub, 'Performance', './?workspace=performance');
    addLink(sub, 'Fundraiser Comparison', './?workspace=comparison');
    addLink(sub, 'Premiums', 'premium-analytics.html', premiumActive, active === 'premium');
    addLink(sub, 'Reports', 'reports.html', !premiumActive, active === 'reports' && !report);
  }
  nav.append(row, sub);
  shell.appendChild(nav);
  placeholder.replaceWith(shell);
})();
