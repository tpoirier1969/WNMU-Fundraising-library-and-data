(() => {
  'use strict';
  const placeholder = document.querySelector('[data-standalone-navigation]');
  if (!placeholder) return;
  const active = String(placeholder.dataset.active || '').trim();
  const params = new URL(window.location.href).searchParams;
  const report = params.get('report');
  const dataActive = (active === 'reports' && report === 'preflight') || (active === 'premium' && params.get('view') === 'data');
  const premiumActive = active === 'premium' || active === 'premium-report';
  const shell = document.createElement('div');
  shell.className = 'standalone-nav-shell';
  const nav = document.createElement('nav');
  nav.className = 'standalone-nav';
  nav.setAttribute('aria-label', 'WNMU Pledge navigation');
  const row = document.createElement('div');
  row.className = 'standalone-nav-row module-nav';
  row.setAttribute('role','navigation');
  row.setAttribute('aria-label','Main modules');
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

  addLink(row, 'Program Library', './?workspace=library');
  addLink(row, 'Fundraiser Scheduler', './?workspace=scheduling');
  addLink(row, 'Analytics', './?workspace=performance', !dataActive, false);
  addLink(row, 'Data Management', './?workspace=imports', dataActive, false);
  if (dataActive) {
    addLink(sub, 'Pledge Report Imports', './?workspace=imports');
    addLink(sub, 'Data Health', 'reports.html?report=preflight', active === 'reports');
    addLink(sub, 'Premium Data', 'premium-analytics.html?view=data', active === 'premium');
  } else {
    addLink(sub, 'Performance', './?workspace=performance');
    addLink(sub, 'Fundraiser Comparison', './?workspace=comparison');
    addLink(sub, 'Premiums', 'premium-analytics.html', premiumActive, active === 'premium');
    addLink(sub, 'Reports', 'reports.html', !premiumActive, active === 'reports' && !report);
  }
  const container = placeholder.parentElement;
  const header = container?.querySelector('.report-topbar, .premium-topbar');
  const brand = header?.querySelector('.report-brand, .premium-brand');
  const actions = header?.querySelector('.report-top-actions, .premium-actions');
  if (header && brand && actions) {
    header.classList.add('unified-module-header');
    const main = container.querySelector('.report-main, .premium-main');
    // Keep the original report title and ID; only relocate it from the global header.
    if (brand.classList.contains('report-brand') && main) {
      const originalTitle = brand.querySelector('h1');
      const originalSubtitle = brand.querySelector('p');
      if (originalTitle) {
        const heading = document.createElement('div');
        heading.className = 'standalone-workspace-title';
        heading.appendChild(originalTitle);
        if (originalSubtitle) heading.appendChild(originalSubtitle);
        main.prepend(heading);
      }
    }
    const titleBox = brand.querySelector('div') || document.createElement('div');
    titleBox.replaceChildren();
    const station = document.createElement('div');
    station.className = 'unified-brand-station';
    station.textContent = 'WNMU-TV PBS';
    const title = document.createElement('div');
    title.className = 'unified-brand-title';
    title.textContent = 'Pledge Program Library';
    titleBox.append(station,title);
    if (!titleBox.parentElement) brand.appendChild(titleBox);
    header.insertBefore(row,actions);
    const home = document.createElement('a');
    home.className = 'unified-home-link';
    home.href = 'https://tpoirier1969.github.io/WNMU-Home/';
    home.textContent = 'WNMU HOME';
    actions.prepend(home);
    nav.appendChild(sub);
  } else {
    nav.append(row,sub);
  }
  shell.appendChild(nav);
  placeholder.replaceWith(shell);
})();
