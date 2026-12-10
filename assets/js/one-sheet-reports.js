(() => {
  'use strict';

  const A = window.WNMUOneSheetAnalysis;
  const cfg = window.PLEDGE_MANAGER_CONFIG || {};
  const WEATHER_LOCATIONS = [
    { name: 'Ironwood', latitude: 46.4547, longitude: -90.1710 },
    { name: 'Houghton', latitude: 47.1211, longitude: -88.5690 },
    { name: 'Marquette', latitude: 46.5436, longitude: -87.3954 },
    { name: 'Escanaba', latitude: 45.7452, longitude: -87.0646 },
    { name: 'Sault Ste. Marie', latitude: 46.4953, longitude: -84.3453 }
  ];
  const CHART_STYLES = [
    { stroke: '#145f91', dash: '', width: 2.75 },
    { stroke: '#7a3e65', dash: '12 5', width: 2.25 },
    { stroke: '#2d6a4f', dash: '2 5', width: 2.5 },
    { stroke: '#9a5b13', dash: '12 4 2 4', width: 2.75 },
    { stroke: '#4f5d75', dash: '6 3', width: 2 },
    { stroke: '#6f4e37', dash: '9 3 2 3', width: 2.25 },
    { stroke: '#5f6f2d', dash: '3 3', width: 2.25 },
    { stroke: '#6b5b95', dash: '14 4', width: 2.5 }
  ];

  const CHART_NODE_OVERLAP_DISTANCE = 10;
  const HISTORICAL_EVENT_ANNOTATIONS = [
    { type: 'band', start: '2007-12-01', end: '2009-06-30', label: 'Great Recession · Dec 2007–Jun 2009', lines: ['Great Recession', 'Dec 2007–Jun 2009'], lane: 0 },
    { type: 'marker', date: '2018-01-01', label: 'Federal tax-law changes · Jan 2018', lines: ['Federal tax-law changes', 'Jan 2018'], lane: 0 },
    { type: 'marker', date: '2019-02-01', label: 'WNMU Passport · Feb 2019', lines: ['WNMU Passport', 'Feb 2019'], lane: 1 },
    { type: 'band', start: '2020-03-11', end: '2023-05-11', label: 'COVID emergency period · Mar 2020–May 2023', lines: ['COVID emergency period', 'Mar 2020–May 2023'], lane: 3 },
    { type: 'marker', date: '2020-03-11', label: 'COVID emergency begins · Mar 2020', lines: ['COVID emergency begins', 'Mar 2020'], lane: 2 },
    { type: 'marker', date: '2023-05-11', label: 'COVID emergency ends · May 2023', lines: ['COVID emergency ends', 'May 2023'], lane: 0 },
    { type: 'marker', date: '2025-07-24', label: 'CPB funding rescinded · Jul 2025', lines: ['CPB funding rescinded', 'Jul 2025'], lane: 1 }
  ];

  const state = {
    client: null,
    schedules: [],
    airings: [],
    rawAiringsCount: 0,
    supersededAiringsCount: 0,
    library: [],
    indexes: null,
    analysesById: new Map(),
    weatherByDate: new Map(),
    weatherLoadedSchedules: new Set(),
    selectedIds: new Set(),
    season: '',
    activeFundraiserId: '',
    loadingWeather: false,
    durationApprovals: new Set(),
    historicalStartDate: '',
    historicalEndDate: '',
    historicalSeason: 'all',
    historicalCorrespondingView: 'groups'
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function money(value, digits = 0) {
    return Number(value || 0).toLocaleString(undefined, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function compactMoney(value) {
    const numeric = Number(value || 0);
    if (Math.abs(numeric) >= 1000000) return `$${(numeric / 1000000).toFixed(2)}m`;
    if (Math.abs(numeric) >= 1000) return `$${(numeric / 1000).toFixed(2)}k`;
    return money(numeric);
  }

  function count(value, digits = 0) {
    return Number(value || 0).toLocaleString(undefined, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function hours(minutes) {
    return `${(Number(minutes || 0) / 60).toFixed(1)}h`;
  }

  function percent(value, digits = 0) {
    return `${(Number(value || 0) * 100).toFixed(digits)}%`;
  }

  function formatDate(value, withYear = true) {
    const date = value instanceof Date ? value : A.parseDate(value);
    if (!date) return '—';
    return date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(withYear ? { year: 'numeric' } : {})
    });
  }

  function formatTime(minutes) {
    if (!Number.isFinite(Number(minutes))) return '—';
    const numeric = Number(minutes);
    const dayOffset = Math.floor(numeric / 1440);
    const normalized = ((numeric % 1440) + 1440) % 1440;
    const hour24 = Math.floor(normalized / 60);
    const minute = Math.round(normalized % 60);
    const suffix = hour24 >= 12 ? 'PM' : 'AM';
    const label = `${hour24 % 12 || 12}:${String(minute).padStart(2, '0')} ${suffix}`;
    return dayOffset > 0 ? `${label} +${dayOffset}` : label;
  }

  function chartLabel(value, maxLength = 17) {
    const text = String(value || '');
    return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text;
  }

  function niceStep(target) {
    const safe = Math.max(1, Number(target || 1));
    const power = 10 ** Math.floor(Math.log10(safe));
    const ratio = safe / power;
    const multiplier = ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10;
    return multiplier * power;
  }

  function chartScale(series = [], tickCount = 4) {
    const values = series.flatMap((item) => (item.values || []).filter((value) => Number.isFinite(Number(value))).map(Number));
    const maxValue = Math.max(0, ...values);
    const step = niceStep((maxValue || 1) / tickCount);
    const max = Math.max(step, Math.ceil((maxValue || 1) / step) * step);
    return { max, step };
  }

  function chartLegend(series = []) {
    return `<div class="chart-legend">${series.map((item, index) => {
      const style = item.style || CHART_STYLES[index % CHART_STYLES.length];
      return `<span><svg viewBox="0 0 36 12" aria-hidden="true"><line x1="2" y1="6" x2="34" y2="6" stroke="${style.stroke}" stroke-width="${style.width}"${style.dash ? ` stroke-dasharray="${style.dash}"` : ''}/><circle cx="18" cy="6" r="3" fill="#fff" stroke="${style.stroke}" stroke-width="2"/></svg><strong>${escapeHtml(item.label)}</strong></span>`;
    }).join('')}</div>`;
  }

  function lineChartSvg({ labels = [], series = [], ariaLabel = 'Fundraiser comparison line graph', className = '', legendTop = false, yLabel = 'Broadcast dollars', axisFormatter = compactMoney, pointFormatter = money, xLabelEvery = 1, verticalGridEvery = 0, xDisplayLabels = null, xDateValues = null, eventAnnotations = [] } = {}) {
    if (!labels.length || !series.length) return '<div class="chart-empty">No chartable results.</div>';
    const displayLabels = Array.isArray(xDisplayLabels) && xDisplayLabels.length === labels.length ? xDisplayLabels : labels;
    const dateValues = Array.isArray(xDateValues) && xDateValues.length === labels.length ? xDateValues : null;
    const hasEventAnnotations = Boolean(dateValues && eventAnnotations?.length);
    const crowdedChronology = displayLabels.length > 20;
    const width = hasEventAnnotations ? 980 : (crowdedChronology ? 920 : 760);
    const height = hasEventAnnotations ? 400 : 285;
    const margin = {
      left: 70,
      right: 24,
      top: hasEventAnnotations ? 108 : 22,
      bottom: crowdedChronology ? 118 : (labels.length > 8 ? 92 : 62)
    };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const { max, step } = chartScale(series);
    const xAt = (position) => labels.length === 1 ? margin.left + (plotWidth / 2) : margin.left + ((plotWidth * position) / (labels.length - 1));
    const x = (index) => xAt(index);
    const dateTimes = dateValues ? dateValues.map((value) => A.parseDate(value)?.getTime() ?? null) : null;
    const xForDate = (value) => {
      if (!dateTimes || labels.length < 2) return null;
      const target = A.parseDate(value)?.getTime();
      const valid = dateTimes.map((time, index) => ({ time, index })).filter((item) => Number.isFinite(item.time));
      if (!Number.isFinite(target) || valid.length < 2) return null;
      if (target <= valid[0].time) return xAt(valid[0].index);
      if (target >= valid[valid.length - 1].time) return xAt(valid[valid.length - 1].index);
      for (let index = 1; index < valid.length; index += 1) {
        const previous = valid[index - 1];
        const next = valid[index];
        if (target > next.time) continue;
        const span = Math.max(1, next.time - previous.time);
        const fraction = Math.max(0, Math.min(1, (target - previous.time) / span));
        return xAt(previous.index + ((next.index - previous.index) * fraction));
      }
      return null;
    };
    const y = (value) => margin.top + plotHeight - ((Math.max(0, Number(value || 0)) / max) * plotHeight);
    const tickCount = Math.max(1, Math.round(max / step));
    const yTicks = Array.from({ length: tickCount + 1 }, (_item, index) => index * step);
    const rotate = displayLabels.length > 8 || displayLabels.some((label) => String(label).length > 12);
    const xLabelAngle = crowdedChronology ? -68 : -46;
    const xLabels = displayLabels.map((label, index) => {
      if (index % Math.max(1, Number(xLabelEvery || 1)) !== 0 && index !== labels.length - 1) return '';
      const xpos = x(index);
      const ypos = margin.top + plotHeight + 21;
      const labelText = escapeHtml(chartLabel(label, rotate ? (crowdedChronology ? 18 : 15) : 19));
      return rotate
        ? `<text class="chart-x-label" x="${xpos.toFixed(1)}" y="${ypos}" text-anchor="end" transform="rotate(${xLabelAngle} ${xpos.toFixed(1)} ${ypos})">${labelText}</text>`
        : `<text class="chart-x-label" x="${xpos.toFixed(1)}" y="${ypos}" text-anchor="middle">${labelText}</text>`;
    }).join('');
    const verticalGrid = verticalGridEvery > 0 ? labels.map((_label, index) => {
      if (index % Math.max(1, Number(verticalGridEvery)) !== 0 && index !== labels.length - 1) return '';
      const xpos = x(index);
      return `<g><line x1="${xpos.toFixed(1)}" y1="${margin.top}" x2="${xpos.toFixed(1)}" y2="${margin.top + plotHeight}" class="chart-grid-line chart-grid-line-vertical"/><line x1="${xpos.toFixed(1)}" y1="${margin.top + plotHeight}" x2="${xpos.toFixed(1)}" y2="${margin.top + plotHeight + 6}" class="chart-axis"/></g>`;
    }).join('') : '';
    const grid = yTicks.map((value) => {
      const ypos = y(value);
      return `<g><line x1="${margin.left}" y1="${ypos.toFixed(1)}" x2="${width - margin.right}" y2="${ypos.toFixed(1)}" class="chart-grid-line"/><text x="${margin.left - 9}" y="${(ypos + 4).toFixed(1)}" text-anchor="end">${escapeHtml(axisFormatter(value))}</text></g>`;
    }).join('');
    const eventLabelLines = (item = {}) => {
      if (Array.isArray(item.lines) && item.lines.length) return item.lines.slice(0, 3).map((line) => A.text(line)).filter(Boolean);
      const words = A.text(item.label || '').split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      const lines = [];
      let current = '';
      words.forEach((word) => {
        const candidate = current ? `${current} ${word}` : word;
        if (candidate.length <= 22 || !current) current = candidate;
        else {
          lines.push(current);
          current = word;
        }
      });
      if (current) lines.push(current);
      return lines.slice(0, 3);
    };
    const eventText = (item, xpos, labelY) => {
      const lines = eventLabelLines(item);
      return `<text class="chart-event-label" x="${xpos.toFixed(1)}" y="${labelY}" text-anchor="middle"><title>${escapeHtml(item.label)}</title>${lines.map((line, lineIndex) => `<tspan x="${xpos.toFixed(1)}" dy="${lineIndex === 0 ? 0 : 11}">${escapeHtml(line)}</tspan>`).join('')}</text>`;
    };
    const eventBands = hasEventAnnotations ? eventAnnotations.filter((item) => item.type === 'band').map((item) => {
      const startX = xForDate(item.start);
      const endX = xForDate(item.end);
      if (!(Number.isFinite(startX) && Number.isFinite(endX))) return '';
      const left = Math.min(startX, endX);
      const bandWidth = Math.max(1, Math.abs(endX - startX));
      const centerX = left + (bandWidth / 2);
      const lane = Math.max(0, Number(item.lane || 0));
      const labelY = 16 + (lane * 22);
      const lines = eventLabelLines(item);
      const leaderStartY = labelY + (Math.max(0, lines.length - 1) * 11) + 5;
      return `<g class="chart-event-band"><rect x="${left.toFixed(1)}" y="${margin.top}" width="${bandWidth.toFixed(1)}" height="${plotHeight}" fill="#dbe3e7" fill-opacity="0.42"/><line class="chart-event-leader" x1="${centerX.toFixed(1)}" y1="${leaderStartY}" x2="${centerX.toFixed(1)}" y2="${margin.top - 3}"/>${eventText(item, centerX, labelY)}</g>`;
    }).join('') : '';
    const eventMarkers = hasEventAnnotations ? eventAnnotations.filter((item) => item.type === 'marker').map((item) => {
      const xpos = xForDate(item.date);
      if (!Number.isFinite(xpos)) return '';
      const lane = Math.max(0, Number(item.lane || 0));
      const labelY = 16 + (lane * 22);
      const lines = eventLabelLines(item);
      const leaderStartY = labelY + (Math.max(0, lines.length - 1) * 11) + 5;
      return `<g class="chart-event-marker"><line class="chart-event-leader" x1="${xpos.toFixed(1)}" y1="${leaderStartY}" x2="${xpos.toFixed(1)}" y2="${margin.top - 3}"/><line class="chart-event-guide" x1="${xpos.toFixed(1)}" y1="${margin.top}" x2="${xpos.toFixed(1)}" y2="${margin.top + plotHeight}"/>${eventText(item, xpos, labelY)}</g>`;
    }).join('') : '';
    const eventLayer = `${eventBands}${eventMarkers}`;
    const interactivePoints = series.flatMap((item, seriesIndex) => (item.values || []).map((value, index) => {
      const tooltip = item.tooltips?.[index] || null;
      if (!tooltip || value === null || value === undefined || !Number.isFinite(Number(value))) return null;
      return { seriesIndex, index, x: x(index), y: y(value), tooltip };
    }).filter(Boolean));
    const tooltipForPoint = (seriesIndex, index, tooltip) => {
      if (!tooltip) return null;
      const point = interactivePoints.find((candidate) => candidate.seriesIndex === seriesIndex && candidate.index === index);
      if (!point) return tooltip;
      const touching = interactivePoints.filter((candidate) => Math.hypot(candidate.x - point.x, candidate.y - point.y) <= CHART_NODE_OVERLAP_DISTANCE);
      return touching.length > 1 ? { sections: touching.map((candidate) => candidate.tooltip) } : tooltip;
    };
    const plotted = series.map((item, seriesIndex) => {
      const style = item.style || CHART_STYLES[seriesIndex % CHART_STYLES.length];
      const values = item.values || [];
      const segments = [];
      let segment = [];
      values.forEach((value, index) => {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) {
          if (segment.length) segments.push(segment);
          segment = [];
          return;
        }
        segment.push([x(index), y(value)]);
      });
      if (segment.length) segments.push(segment);
      const paths = segments.map((points) => `<polyline points="${points.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ')}" fill="none" stroke="${style.stroke}" stroke-width="${style.width}" stroke-linejoin="round" stroke-linecap="round"${style.dash ? ` stroke-dasharray="${style.dash}"` : ''}/>`).join('');
      const points = values.map((value, index) => {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
        const tooltip = tooltipForPoint(seriesIndex, index, item.tooltips?.[index] || null);
        const title = `${item.label} · ${labels[index]}: ${pointFormatter(value)}`;
        if (!tooltip) return `<circle cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="4" fill="#fff" stroke="${style.stroke}" stroke-width="2"><title>${escapeHtml(title)}</title></circle>`;
        const payload = encodeURIComponent(JSON.stringify(tooltip));
        return `<g class="chart-node" tabindex="0" role="button" aria-label="${escapeHtml(title)}. Hover or focus for program titles." data-chart-tooltip="${escapeHtml(payload)}"><circle class="chart-node-hit" cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="11"/><circle class="chart-node-marker" cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="4" fill="#fff" stroke="${style.stroke}" stroke-width="2"/></g>`;
      }).join('');
      return `${paths}${points}`;
    }).join('');
    const legend = chartLegend(series);
    const svg = `<svg class="report-line-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(ariaLabel)}"><line x1="${margin.left}" y1="${margin.top + plotHeight}" x2="${width - margin.right}" y2="${margin.top + plotHeight}" class="chart-axis"/><line x1="${margin.left}" y1="${margin.top}" x2="${margin.left}" y2="${margin.top + plotHeight}" class="chart-axis"/>${grid}${verticalGrid}${eventLayer}${plotted}${xLabels}<text x="18" y="${margin.top + (plotHeight / 2)}" transform="rotate(-90 18 ${margin.top + (plotHeight / 2)})" text-anchor="middle" class="chart-axis-title">${escapeHtml(yLabel)}</text></svg>`;
    const chartClasses = ['report-chart', hasEventAnnotations ? 'report-chart-annotated' : '', className].filter(Boolean).map(escapeHtml).join(' ');
    return `<div class="${chartClasses}">${legendTop ? legend : ''}${svg}${legendTop ? '' : legend}</div>`;
  }

  function barChartSvg({ labels = [], series = [], ariaLabel = 'Fundraiser bar graph', className = '', yLabel = 'Broadcast $ / pledge hour', axisFormatter = compactMoney, pointFormatter = money } = {}) {
    if (!labels.length || !series.length) return '<div class="chart-empty">No chartable results.</div>';
    const width = 760;
    const height = 310;
    const margin = { left: 72, right: 18, top: 28, bottom: labels.length > 6 ? 92 : 66 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const cleanSeries = series.map((item) => ({ ...item, values: (item.values || []).map((value) => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null)) }));
    const { max, step } = chartScale(cleanSeries);
    const tickCount = Math.max(1, Math.round(max / step));
    const yTicks = Array.from({ length: tickCount + 1 }, (_item, index) => index * step);
    const y = (value) => margin.top + plotHeight - ((Math.max(0, Number(value || 0)) / max) * plotHeight);
    const groupWidth = plotWidth / Math.max(1, labels.length);
    const innerWidth = Math.max(8, groupWidth * 0.74);
    const barGap = 2;
    const barWidth = Math.max(3, (innerWidth - (barGap * Math.max(0, cleanSeries.length - 1))) / Math.max(1, cleanSeries.length));
    const rotate = labels.length > 6 || labels.some((label) => String(label).length > 11);
    const grid = yTicks.map((value) => {
      const ypos = y(value);
      return `<g><line x1="${margin.left}" y1="${ypos.toFixed(1)}" x2="${width - margin.right}" y2="${ypos.toFixed(1)}" class="chart-grid-line"/><text x="${margin.left - 9}" y="${(ypos + 4).toFixed(1)}" text-anchor="end">${escapeHtml(axisFormatter(value))}</text></g>`;
    }).join('');
    const bars = cleanSeries.map((item, seriesIndex) => {
      const style = item.style || CHART_STYLES[seriesIndex % CHART_STYLES.length];
      return item.values.map((value, index) => {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
        const x = margin.left + (index * groupWidth) + ((groupWidth - innerWidth) / 2) + (seriesIndex * (barWidth + barGap));
        const ypos = y(value);
        const h = Math.max(0, (margin.top + plotHeight) - ypos);
        const title = `${item.label} · ${labels[index]}: ${pointFormatter(value)}`;
        const rect = `<rect class="chart-bar" x="${x.toFixed(1)}" y="${ypos.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${style.stroke}" fill-opacity="0.72" stroke="${style.stroke}" stroke-width="${Math.max(2, style.width - 1)}"/>`;
        const tooltip = item.tooltips?.[index] || null;
        if (!tooltip) return `${rect.slice(0, -2)}><title>${escapeHtml(title)}</title></rect>`;
        const payload = encodeURIComponent(JSON.stringify(tooltip));
        return `<g class="chart-node" tabindex="0" role="button" aria-label="${escapeHtml(title)}. Hover or focus for program titles." data-chart-tooltip="${escapeHtml(payload)}">${rect}</g>`;
      }).join('');
    }).join('');
    const xLabels = labels.map((label, index) => {
      const xpos = margin.left + (index * groupWidth) + (groupWidth / 2);
      const ypos = margin.top + plotHeight + 22;
      const value = escapeHtml(chartLabel(label, rotate ? 16 : 20));
      return rotate
        ? `<text x="${xpos.toFixed(1)}" y="${ypos}" text-anchor="end" transform="rotate(-38 ${xpos.toFixed(1)} ${ypos})">${value}</text>`
        : `<text x="${xpos.toFixed(1)}" y="${ypos}" text-anchor="middle">${value}</text>`;
    }).join('');
    const legend = cleanSeries.length > 1 ? chartLegend(cleanSeries) : '';
    const svg = `<svg class="report-line-chart-svg report-bar-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(ariaLabel)}"><line x1="${margin.left}" y1="${margin.top + plotHeight}" x2="${width - margin.right}" y2="${margin.top + plotHeight}" class="chart-axis"/><line x1="${margin.left}" y1="${margin.top}" x2="${margin.left}" y2="${margin.top + plotHeight}" class="chart-axis"/>${grid}${bars}${xLabels}<text x="18" y="${margin.top + (plotHeight / 2)}" transform="rotate(-90 18 ${margin.top + (plotHeight / 2)})" text-anchor="middle" class="chart-axis-title">${escapeHtml(yLabel)}</text></svg>`;
    return `<div class="report-chart ${escapeHtml(className)}">${svg}${legend}</div>`;
  }

  function chartTooltipElement() {
    let tooltip = document.getElementById('chart-hover-tooltip');
    if (tooltip) return tooltip;
    tooltip = document.createElement('div');
    tooltip.id = 'chart-hover-tooltip';
    tooltip.className = 'chart-hover-tooltip hidden';
    tooltip.setAttribute('role', 'status');
    document.body.appendChild(tooltip);
    return tooltip;
  }

  function positionChartTooltip(tooltip, clientX, clientY) {
    const gap = 14;
    const pad = 10;
    tooltip.style.left = `${clientX + gap}px`;
    tooltip.style.top = `${clientY + gap}px`;
    const rect = tooltip.getBoundingClientRect();
    let left = clientX + gap;
    let top = clientY + gap;
    if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, clientX - rect.width - gap);
    if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, clientY - rect.height - gap);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }

  function showChartTooltip(node, clientX, clientY) {
    const encoded = node?.getAttribute('data-chart-tooltip') || '';
    if (!encoded) return;
    let payload;
    try {
      payload = JSON.parse(decodeURIComponent(encoded));
    } catch (_error) {
      return;
    }
    const tooltip = chartTooltipElement();
    const renderSection = (section = {}) => {
      const lines = Array.isArray(section.lines) ? section.lines.filter(Boolean) : [];
      const emptyMessage = section.emptyMessage || 'No program titles are associated with this chart point.';
      return `<div class="chart-tooltip-section"><strong>${escapeHtml(section.title || '')}</strong>${section.detail ? `<span>${escapeHtml(section.detail)}</span>` : ''}${lines.length ? `<ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : `<em>${escapeHtml(emptyMessage)}</em>`}</div>`;
    };
    const sections = Array.isArray(payload.sections) ? payload.sections.filter(Boolean) : [];
    tooltip.innerHTML = (sections.length ? sections : [payload]).map(renderSection).join(sections.length > 1 ? '<hr aria-hidden="true">' : '');
    tooltip.classList.remove('hidden');
    positionChartTooltip(tooltip, clientX, clientY);
  }

  function hideChartTooltip() {
    document.getElementById('chart-hover-tooltip')?.classList.add('hidden');
  }

  function bindChartTooltips(root = document) {
    $$('.chart-node[data-chart-tooltip]', root).forEach((node) => {
      if (node.dataset.tooltipBound === 'true') return;
      node.dataset.tooltipBound = 'true';
      node.addEventListener('mouseenter', (event) => showChartTooltip(node, event.clientX, event.clientY));
      node.addEventListener('mousemove', (event) => positionChartTooltip(chartTooltipElement(), event.clientX, event.clientY));
      node.addEventListener('mouseleave', hideChartTooltip);
      node.addEventListener('focus', () => {
        const rect = node.getBoundingClientRect();
        showChartTooltip(node, rect.left + (rect.width / 2), rect.top + (rect.height / 2));
      });
      node.addEventListener('blur', hideChartTooltip);
    });
  }

  function incomeBarChartSvg(days = [], analysis = null) {
    if (!days.length) return '<div class="chart-empty">No daily results.</div>';
    const width = 760;
    const height = 304;
    const margin = { left: 70, right: 18, top: 26, bottom: 92 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const maxValue = Math.max(1, ...days.map((day) => Number(day.dollars || 0)));
    const step = niceStep(maxValue / 4);
    const max = Math.max(step, Math.ceil(maxValue / step) * step);
    const y = (value) => margin.top + plotHeight - ((Math.max(0, Number(value || 0)) / max) * plotHeight);
    const tickCount = Math.max(1, Math.round(max / step));
    const yTicks = Array.from({ length: tickCount + 1 }, (_item, index) => index * step);
    const grid = yTicks.map((value) => {
      const ypos = y(value);
      return `<g><line x1="${margin.left}" y1="${ypos.toFixed(1)}" x2="${width - margin.right}" y2="${ypos.toFixed(1)}" class="chart-grid-line"/><text x="${margin.left - 9}" y="${(ypos + 4).toFixed(1)}" text-anchor="end">${escapeHtml(compactMoney(value))}</text></g>`;
    }).join('');
    const slot = plotWidth / days.length;
    const barWidth = Math.max(12, Math.min(46, slot * 0.68));
    const bars = days.map((day, index) => {
      const dollars = Number(day.dollars || 0);
      const xpos = margin.left + (slot * index) + ((slot - barWidth) / 2);
      const ypos = y(dollars);
      const barHeight = Math.max(dollars > 0 ? 2 : 0, margin.top + plotHeight - ypos);
      const center = xpos + (barWidth / 2);
      const weather = weatherParts(day);
      const title = `${formatDate(day.date)}: ${money(dollars)}`;
      const tooltip = analysis ? {
        title: `${formatDate(day.date)} · ${day.weekday || ''}`.trim(),
        detail: `${money(dollars)} Broadcast · ${money(day.dollarsPerHour)}/hr · ${count(day.pledges)} pledges`,
        lines: programResultsForFundraiserDay(analysis, day).map((item) => item.known ? `${item.title} — ${money(item.dollars)}` : `${item.title} — result unavailable`)
      } : null;
      const rect = `<rect class="chart-bar" x="${xpos.toFixed(1)}" y="${ypos.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barHeight.toFixed(1)}" rx="2" fill="#3d789d"/>`;
      const bar = tooltip
        ? `<g class="chart-node" tabindex="0" role="button" aria-label="${escapeHtml(title)}. Hover or focus for program titles." data-chart-tooltip="${escapeHtml(encodeURIComponent(JSON.stringify(tooltip)))}">${rect}</g>`
        : `${rect.slice(0, -2)}><title>${escapeHtml(title)}</title></rect>`;
      return `<g>${bar}<text x="${center.toFixed(1)}" y="${Math.max(14, ypos - 7).toFixed(1)}" text-anchor="middle" class="chart-value-label">${escapeHtml(compactMoney(dollars))}</text><text x="${center.toFixed(1)}" y="${margin.top + plotHeight + 20}" text-anchor="middle">${escapeHtml(formatDate(day.date, false))}</text><text x="${center.toFixed(1)}" y="${margin.top + plotHeight + 36}" text-anchor="middle" class="chart-secondary-label">${escapeHtml(String(day.weekday || '').slice(0, 3))}</text><text x="${center.toFixed(1)}" y="${margin.top + plotHeight + 52}" text-anchor="middle" class="chart-secondary-label chart-weather-label chart-weather-temp">${escapeHtml(weather.temp)}</text><text x="${center.toFixed(1)}" y="${margin.top + plotHeight + 68}" text-anchor="middle" class="chart-secondary-label chart-weather-label chart-weather-precip">${escapeHtml(weather.precip)}</text></g>`;
    }).join('');
    return `<div class="report-chart income-chart"><svg class="income-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily Broadcast income across the fundraiser"><line x1="${margin.left}" y1="${margin.top + plotHeight}" x2="${width - margin.right}" y2="${margin.top + plotHeight}" class="chart-axis"/><line x1="${margin.left}" y1="${margin.top}" x2="${margin.left}" y2="${margin.top + plotHeight}" class="chart-axis"/>${grid}${bars}<text x="18" y="${margin.top + (plotHeight / 2)}" transform="rotate(-90 18 ${margin.top + (plotHeight / 2)})" text-anchor="middle" class="chart-axis-title">Broadcast dollars</text></svg></div>`;
  }

  function reportMode() {
    return new URLSearchParams(window.location.search).get('report') || 'hub';
  }

  function setStatus(message = '', type = '') {
    const node = $('#report-status');
    if (!node) return;
    node.textContent = message;
    node.className = `report-status${type ? ` ${type}` : ''}`;
  }

  function showAccessDenied(message) {
    document.body.classList.add('report-access-denied');
    const gate = $('#report-access-gate');
    const app = $('#report-app');
    if (app) app.classList.add('hidden');
    if (!gate) return;
    gate.classList.remove('hidden');
    gate.innerHTML = `
      <div class="report-gate-card">
        <img src="assets/WNMU-TV-logo-head2019.png" alt="WNMU-TV PBS logo">
        <div class="report-kicker">Admin report center</div>
        <h1>Admin access required</h1>
        <p>${escapeHtml(message || 'Sign in as an administrator from the Pledge Program Library, then return to this page.')}</p>
        <a class="report-button primary" href="./">Open Pledge Program Library</a>
      </div>`;
  }

  function makeClient() {
    if (!window.supabase?.createClient) throw new Error('Supabase library did not load.');
    if (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) throw new Error('Supabase configuration is missing.');
    return window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        storage: window.localStorage
      }
    });
  }

  async function requireAdmin() {
    state.client = makeClient();
    const { data, error } = await state.client.auth.getSession();
    if (error) throw error;
    const session = data?.session || null;
    const email = String(session?.user?.email || '').trim().toLowerCase();
    const adminEmails = Array.isArray(cfg.ADMIN_EMAILS)
      ? cfg.ADMIN_EMAILS.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean)
      : [];
    const isAdmin = Boolean(session && (!adminEmails.length || (email && adminEmails.includes(email))));
    if (!isAdmin) {
      showAccessDenied(session
        ? `${email || 'This account'} is signed in, but does not have administrator report access.`
        : 'Sign in as an administrator from the Pledge Program Library, then return to this page.');
      return false;
    }
    const role = $('#report-role');
    if (role) role.textContent = email ? `Admin · ${email}` : 'Admin';
    return true;
  }

  async function fetchAll(table, select = '*', orderField = '') {
    const rows = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      let query = state.client.from(table).select(select).range(from, from + pageSize - 1);
      if (orderField) query = query.order(orderField, { ascending: true });
      const { data, error } = await query;
      if (error) throw error;
      const chunk = Array.isArray(data) ? data : [];
      rows.push(...chunk);
      if (chunk.length < pageSize) break;
    }
    return rows;
  }

  async function loadData() {
    setStatus('Loading fundraiser history…');
    const [scheduleRows, airings, library] = await Promise.all([
      fetchAll('pledge_fundraiser_schedules', 'id,title,start_date,end_date,created_at,updated_at,schedule_data', 'start_date'),
      fetchAll('pledge_program_airings_v2', '*', 'air_date'),
      fetchAll('pledge_programs_v2', '*')
    ]);
    state.rawSchedules = scheduleRows.map(A.normalizeSchedule);
    state.schedules = A.prepareSchedules(state.rawSchedules).filter((schedule) => schedule.startDate && schedule.endDate && schedule.year);
    const canonicalAirings = A.canonicalizeImportedAirings ? A.canonicalizeImportedAirings(airings) : airings;
    state.rawAiringsCount = airings.length;
    state.supersededAiringsCount = Math.max(0, airings.length - canonicalAirings.length);
    state.airings = canonicalAirings;
    state.library = library;
    state.indexes = A.buildLibraryIndexes(library);
    state.analysesById.clear();
    setStatus(`${count(state.schedules.length)} fundraiser periods available.`);
  }

  function analysisFor(schedule) {
    if (!schedule) return null;
    if (!state.analysesById.has(schedule.id)) {
      state.analysesById.set(schedule.id, A.analyzeSchedule(schedule, state.airings, state.indexes));
    }
    return state.analysesById.get(schedule.id);
  }

  function durationSignature(analyses = []) {
    return analyses.map((analysis) => analysis.schedule?.id).filter(Boolean).sort().join('|');
  }

  function removeDurationModal() {
    $('#duration-warning-modal')?.remove();
  }

  function isNonSpecificLabel(value) {
    const key = A.lookupKey(value);
    const compact = key.replace(/\s+/g, '');
    return compact === 'nspl'
      || key === 'non specific'
      || key === 'non specific pledge'
      || key === 'non specific pledges'
      || key === 'non specific web pledge'
      || key === 'non specific web pledges';
  }

  function rowIsNonSpecific(row = {}) {
    return [row.title, row.plannedTitle, row.topic].some((value) => isNonSpecificLabel(value));
  }

  function meaningfulMissingDurationRows(analysis = {}) {
    return (analysis.missingDurationRows || []).filter((row) => !rowIsNonSpecific(row));
  }

  function missingDurationSummary(analyses = []) {
    const missing = A.missingDurationPrograms(analyses).filter((item) => !isNonSpecificLabel(item.title));
    const dollars = missing.reduce((sum, item) => sum + Number(item.dollars || 0), 0);
    const airings = missing.reduce((sum, item) => sum + Number(item.airings || 0), 0);
    return { missing, dollars, airings };
  }

  function durationCoverageText(analyses = []) {
    const summary = missingDurationSummary(analyses);
    if (!summary.missing.length) return '';
    const titles = [...new Set(summary.missing.map((item) => A.text(item.title)).filter(Boolean))];
    const visible = titles.slice(0, 8);
    const extra = Math.max(0, titles.length - visible.length);
    const affected = visible.length
      ? ` Affected title${titles.length === 1 ? '' : 's'}: ${visible.join(', ')}${extra ? `, plus ${extra} more` : ''}.`
      : '';
    return `${summary.airings} program airing${summary.airings === 1 ? '' : 's'} lack both a usable saved schedule length and a reliable Program Library runtime.${affected} Their Broadcast dollars and pledges remain in factual totals, but those airings are excluded from $/hour calculations and rankings.`;
  }

  function nonSpecificRows(analysis = {}) {
    return (analysis.unmatchedImportedRows || []).filter((row) => rowIsNonSpecific(row));
  }

  function nonSpecificSummary(analysis = {}) {
    const rows = nonSpecificRows(analysis);
    return {
      rows: rows.length,
      dollars: rows.reduce((sum, row) => sum + Number(row.dollars || 0), 0),
      pledges: rows.reduce((sum, row) => sum + Number(row.pledges || 0), 0)
    };
  }

  function unmatchedBroadcastSummary(analysis = {}) {
    const rows = (analysis.unmatchedImportedRows || []).filter((row) => !rowIsNonSpecific(row));
    return {
      rows: rows.length,
      dollars: rows.reduce((sum, row) => sum + Number(row.dollars || 0), 0),
      pledges: rows.reduce((sum, row) => sum + Number(row.pledges || 0), 0)
    };
  }

  function attributionCoverageText(analyses = []) {
    const details = analyses.map((analysis) => {
      const summary = unmatchedBroadcastSummary(analysis);
      if (!summary.rows) return '';
      return `${analysis.schedule?.title || 'Fundraiser'}: ${money(summary.dollars)} across ${count(summary.rows)} imported row${summary.rows === 1 ? '' : 's'}`;
    }).filter(Boolean);
    if (!details.length) return '';
    return `Some imported Broadcast results could not be assigned confidently to a scheduled topic. They remain in Broadcast and program-result totals but are excluded from topic income shares and topic $/hour. ${details.join('; ')}.`;
  }

  async function ensureDurationDecision(analyses = []) {
    const summary = missingDurationSummary(analyses);
    if (!summary.missing.length) return true;
    const signature = durationSignature(analyses);
    if (state.durationApprovals.has(signature)) return true;

    return new Promise((resolve) => {
      removeDurationModal();
      const modal = document.createElement('div');
      modal.id = 'duration-warning-modal';
      modal.className = 'report-modal-backdrop';
      const visible = summary.missing.slice(0, 12);
      const extra = summary.missing.length - visible.length;
      modal.innerHTML = `
        <div class="report-modal" role="dialog" aria-modal="true" aria-labelledby="duration-warning-title">
          <div class="report-kicker">Data quality warning</div>
          <h2 id="duration-warning-title">Program length information is missing</h2>
          <p>These programs have neither a usable saved schedule length nor a reliable Program Library runtime. $/hour would be misleading if the report guessed a duration.</p>
          <div class="duration-warning-list">
            ${visible.map((item) => `<div><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(count(item.airings))} airing${item.airings === 1 ? '' : 's'} · ${escapeHtml(money(item.dollars))} Broadcast $</span></div>`).join('')}
            ${extra > 0 ? `<div><strong>+ ${extra} more title${extra === 1 ? '' : 's'}</strong></div>` : ''}
          </div>
          <p class="report-modal-note">Continue will keep the actual Broadcast dollars and pledges in factual totals, but exclude these airings from duration-based rates and rankings.</p>
          <div class="report-modal-actions">
            <button type="button" class="report-button primary" data-action="continue">Continue with incomplete data</button>
            <button type="button" class="report-button" data-action="library">Return to Pledge Program Library</button>
          </div>
        </div>`;
      document.body.appendChild(modal);
      modal.querySelector('[data-action="continue"]')?.addEventListener('click', () => {
        state.durationApprovals.add(signature);
        removeDurationModal();
        resolve(true);
      });
      modal.querySelector('[data-action="library"]')?.addEventListener('click', () => {
        window.location.href = './';
        resolve(false);
      });
    });
  }

  function renderHub() {
    document.title = 'WNMU One-Sheet Reports';
    $('#report-page-title').textContent = 'One-Sheet Reports';
    $('#report-page-subtitle').textContent = 'Printable retrospective fundraiser analysis';
    $('#report-controls').innerHTML = '';
    $('#report-output').innerHTML = `
      <section class="report-hub">
        <a class="report-card-link" href="reports.html?report=comparison">
          <div class="report-card-number">01</div>
          <div><h2>Fundraiser Comparison</h2><p>Compare 2–8 fundraisers by $/pledge hour, Broadcast totals, corresponding fundraiser days, regional weather, and topic airtime + performance.</p></div><span>Open report →</span>
        </a>
        <a class="report-card-link" href="reports.html?report=fundraiser">
          <div class="report-card-number">02</div>
          <div><h2>Fundraiser Performance Summary</h2><p>Review one fundraiser’s daily income curve, program results, pledge-hour productivity, regional weather, and topic performance.</p></div><span>Open report →</span>
        </a>
        <a class="report-card-link" href="reports.html?report=historical">
          <div class="report-card-number">03</div>
          <div><h2>Historical Fundraiser Analytics</h2><p>Rank historical performance by season, topic, subtopic, start time by day type, weekday/weekend, daypart, break type, and distributor using median $/hour.</p></div><span>Open report →</span>
        </a>
        <a class="report-card-link" href="reports.html?report=preflight">
          <div class="report-card-number">04</div>
          <div><h2>Data Health / Preflight</h2><p>Check report readiness, Broadcast reconciliation, durations, unmatched imports, duplicate fundraisers, topic taxonomy, source links, channel tracking, and historical sample coverage.</p></div><span>Run preflight →</span>
        </a>
      </section>`;
  }

  function seasonsAvailable() {
    const seasons = A.SEASONS.filter((season) => state.schedules.some((schedule) => schedule.season === season));
    if (state.schedules.some((schedule) => !schedule.season)) seasons.push('Special events');
    return seasons;
  }

  function scheduleHasImportedResults(schedule) {
    const analysis = analysisFor(schedule);
    return Boolean((analysis?.importedRows || []).length || Number(analysis?.broadcastDollars || 0) > 0);
  }

  function defaultReportSchedule() {
    return state.schedules.find(scheduleHasImportedResults) || state.schedules[0] || null;
  }

  function defaultSeason() {
    const latest = defaultReportSchedule();
    return latest ? (latest.season || 'Special events') : (seasonsAvailable()[0] || 'all');
  }

  function scheduleOptionLabel(schedule) {
    const analysis = analysisFor(schedule);
    return `${schedule.title} · ${formatDate(schedule.startDate)}–${formatDate(schedule.endDate, false)} · ${(Number(analysis?.scheduledMinutes || 0) / 60).toFixed(1)} hr · ${money(analysis?.broadcastDollars || 0)} Broadcast · ${Number(analysis?.scheduledMinutes) > 0 && !((analysis?.missingDurationRows || []).filter(row => !rowIsNonSpecific(row)).length) ? money(Number(analysis.broadcastDollars || 0) * 60 / Number(analysis.scheduledMinutes)) : '—'}/hr`;
  }

  function schedulePickerDetails(schedule) {
    const analysis = analysisFor(schedule);
    return `${formatDate(schedule.startDate)}–${formatDate(schedule.endDate, false)} · ${(Number(analysis?.scheduledMinutes || 0) / 60).toFixed(1)} hr · ${money(analysis?.broadcastDollars || 0)} Broadcast · ${Number(analysis?.scheduledMinutes) > 0 && !((analysis?.missingDurationRows || []).filter(row => !rowIsNonSpecific(row)).length) ? money(Number(analysis.broadcastDollars || 0) * 60 / Number(analysis.scheduledMinutes)) : '—'}/hr`;
  }

  function comparisonSchedules() {
    return state.schedules.filter((schedule) => {
      if (state.season === 'all') return true;
      if (state.season === 'Special events') return !schedule.season;
      return schedule.season === state.season;
    });
  }

  function ensureDefaultComparisonSelection() {
    const allowed = comparisonSchedules();
    const allowedIds = new Set(allowed.map((schedule) => schedule.id));
    [...state.selectedIds].forEach((id) => {
      if (!allowedIds.has(id)) state.selectedIds.delete(id);
    });
    if (state.selectedIds.size >= 2) return;
    state.selectedIds.clear();
    const completed = allowed.filter(scheduleHasImportedResults);
    const defaults = completed.length >= 2 ? completed : allowed;
    defaults.slice(0, Math.min(3, defaults.length)).forEach((schedule) => state.selectedIds.add(schedule.id));
  }

  function selectedComparisonAnalyses() {
    return state.schedules
      .filter((schedule) => state.selectedIds.has(schedule.id))
      .sort((a, b) => A.text(a.startDate).localeCompare(A.text(b.startDate)))
      .map(analysisFor)
      .filter(Boolean);
  }

  function renderComparisonControls() {
    const available = comparisonSchedules();
    const seasonOptions = [
      '<option value="all">All seasons</option>',
      ...seasonsAvailable().map((season) => `<option value="${escapeHtml(season)}" ${state.season === season ? 'selected' : ''}>${escapeHtml(season)}</option>`)
    ].join('');
    const checks = available.map((schedule) => `
      <label class="report-check">
        <input type="checkbox" value="${escapeHtml(schedule.id)}" ${state.selectedIds.has(schedule.id) ? 'checked' : ''}>
        <span><strong>${escapeHtml(schedule.title)}</strong><small>${escapeHtml(schedulePickerDetails(schedule))}</small></span>
      </label>`).join('');
    $('#report-controls').innerHTML = `
      <div class="report-control-row">
        <label class="report-field"><span>Pledge season</span><select id="report-season">${seasonOptions}</select></label>
        <div class="report-selection"><span>Select 2–8 fundraisers</span><div id="report-fundraiser-checks" class="report-checks">${checks || '<em>No fundraisers in this season.</em>'}</div></div>
        <button type="button" class="report-button" id="report-print">Print report</button>
      </div>`;
    $('#report-season')?.addEventListener('change', (event) => {
      state.season = event.target.value || 'all';
      state.selectedIds.clear();
      ensureDefaultComparisonSelection();
      renderComparisonControls();
      void renderComparisonReport();
    });
    $$('#report-fundraiser-checks input').forEach((input) => {
      input.addEventListener('change', () => {
        if (input.checked && state.selectedIds.size >= 8) {
          input.checked = false;
          setStatus('A comparison report can include up to eight fundraisers.', 'warn');
          return;
        }
        if (input.checked) state.selectedIds.add(input.value);
        else state.selectedIds.delete(input.value);
        void renderComparisonReport();
      });
    });
    $('#report-print')?.addEventListener('click', () => window.print());
  }

  function comparisonHeader(analyses) {
    const policy = A.comparisonChannelPolicy(analyses);
    const season = analyses.every((analysis) => analysis.schedule.season === analyses[0]?.schedule.season) ? analyses[0]?.schedule.season : 'Multi-season';
    const years = analyses.map((analysis) => analysis.schedule.year).filter(Boolean);
    const yearRange = years.length ? `${Math.min(...years)}–${Math.max(...years)}` : '';
    const channels = ['Broadcast', policy.includeOnline ? 'Online' : '', policy.includeMail ? 'Mail' : ''].filter(Boolean).join(' + ');
    return `<header class="sheet-title"><div><div class="report-kicker">WNMU-TV PBS pledge analysis</div><h1>${escapeHtml(season || 'Fundraiser')} Fundraiser Comparison</h1><p>${escapeHtml(yearRange)} · ${analyses.length} fundraisers · Comparable total basis: ${escapeHtml(channels)}</p></div><div class="sheet-stamp">Generated ${escapeHtml(new Date().toLocaleDateString())}</div></header>`;
  }

  function fundraiserColumnHeading(analysis) {
    return `<strong>${escapeHtml(analysis.schedule.title)}</strong><small>${escapeHtml(String(analysis.schedule.year || ''))}</small>`;
  }

  function rateForAnalysis(analysis) {
    return A.dollarsPerHour(analysis.broadcastDollars, analysis.scheduledMinutes);
  }

  function pledgeRateForAnalysis(analysis) {
    return A.pledgesPerHour(analysis.pledges, analysis.scheduledMinutes);
  }

  function knownHoursLabel(analysis) {
    return `<strong>${escapeHtml(hours(analysis.scheduledMinutes))}</strong>`;
  }

  function rateBaseSuffix(rateMinutes, totalMinutes) {
    const rate = Number(rateMinutes || 0);
    const total = Number(totalMinutes || 0);
    return Math.abs(rate - total) >= 0.5 ? ` · ${hours(rate)} rate base` : '';
  }

  function metricMatrix(analyses) {
    const policy = A.comparisonChannelPolicy(analyses);
    const timing = A.firstSaturdaySeasonalOffsets(analyses);
    const head = analyses.map((analysis) => `<th>${fundraiserColumnHeading(analysis)}</th>`).join('');
    const row = (label, values, className = '') => `<tr class="${className}"><th>${escapeHtml(label)}</th>${values.map((value) => `<td>${value}</td>`).join('')}</tr>`;
    const timingCells = timing.map((item) => {
      if (!item.date) return '—';
      const shift = Number(item.daysFromEarliest || 0);
      return `<strong>${escapeHtml(formatDate(item.date))}</strong><small>${shift ? `+${shift} days later in season` : 'earliest selected timing'}</small>`;
    });
    const rows = [
      row('First Saturday', timingCells),
      row('Broadcast $ / pledge hour', analyses.map((a) => `<strong>${escapeHtml(money(rateForAnalysis(a)))}/hr</strong>`), 'metric-primary'),
      row('Broadcast $', analyses.map((a) => `<strong>${escapeHtml(money(a.broadcastDollars))}</strong>`)),
      row('Pledge hours', analyses.map(knownHoursLabel), 'metric-hours'),
      row('Rate-eligible hours', analyses.map((a) => `<strong>${escapeHtml(hours(a.rateEligibleMinutes))}</strong>`)),
      row('Pledges', analyses.map((a) => `<strong>${escapeHtml(count(a.pledges))}</strong>`)),
      row('Pledges / hour', analyses.map((a) => `<strong>${escapeHtml(count(pledgeRateForAnalysis(a), 2))}</strong>`)),
      row('$ / pledge', analyses.map((a) => `<strong>${escapeHtml(money(A.dollarsPerPledge(a.broadcastDollars, a.pledges)))}</strong>`)),
      row('Comparable total', analyses.map((a) => `<strong>${escapeHtml(money(A.comparableTotal(a, policy)))}</strong>`))
    ];
    if (policy.includeOnline) rows.push(row('Online $', analyses.map((a) => escapeHtml(money(a.onlineDollars)))));
    if (policy.includeMail) rows.push(row('Mail $', analyses.map((a) => escapeHtml(money(a.mailDollars)))));
    return `<section class="sheet-section summary-matrix"><h2>Whole-fundraiser comparison</h2><div class="table-scroll"><table><thead><tr><th>Measure</th>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div></section>`;
  }

  function weatherForDay(dateKey) {
    return state.weatherByDate.get(dateKey) || null;
  }

  function weatherParts(day) {
    if (!day) return { temp: '', precip: '' };
    const weather = weatherForDay(day.dateKey);
    if (!weather) return { temp: '—', precip: '—' };
    return {
      temp: Number.isFinite(weather.avgTemp) ? `${Math.round(weather.avgTemp)}°F` : '—',
      precip: Number.isFinite(weather.precip) ? `${weather.precip.toFixed(weather.precip < 0.1 ? 2 : 1)} in` : '—'
    };
  }

  function weatherLine(day) {
    const weather = weatherParts(day);
    if (!(weather.temp || weather.precip)) return '';
    return `${weather.temp} · ${weather.precip}`;
  }

  function programResultsForFundraiserDay(analysis, day) {
    const dateKey = A.text(day?.dateKey || '');
    if (!dateKey) return [];
    const groups = new Map();
    [...(analysis?.placementRows || [])]
      .filter((row) => A.text(row.dateKey) === dateKey && !rowIsNonSpecific(row))
      .sort((a, b) => Number(a.startMinutes ?? 99999) - Number(b.startMinutes ?? 99999))
      .forEach((row) => {
        const title = A.text(row.title || row.plannedTitle || '');
        const key = title.toLowerCase();
        if (!key) return;
        if (!groups.has(key)) groups.set(key, { title, dollars: 0, known: false });
        const item = groups.get(key);
        if (row.known) {
          item.known = true;
          item.dollars += Number(row.dollars || 0);
        }
      });
    return [...groups.values()];
  }

  function programTooltipLinesForRows(rows = [], limit = 24) {
    const groups = new Map();
    (rows || []).filter((row) => !rowIsNonSpecific(row)).forEach((row) => {
      const title = A.text(row.title || row.plannedTitle || '');
      if (!title) return;
      const key = title.toLowerCase();
      if (!groups.has(key)) groups.set(key, { title, dollars: 0, pledges: 0, airings: 0, known: 0 });
      const item = groups.get(key);
      item.airings += 1;
      if (row.known) {
        item.known += 1;
        item.dollars += Number(row.dollars || 0);
        item.pledges += Number(row.pledges || 0);
      }
    });
    const items = [...groups.values()].sort((a, b) => Number(b.dollars || 0) - Number(a.dollars || 0) || a.title.localeCompare(b.title));
    const shown = items.slice(0, limit).map((item) => item.known
      ? `${item.title} — ${money(item.dollars)} · ${count(item.pledges)} pledge${Number(item.pledges) === 1 ? '' : 's'}${item.airings > 1 ? ` · ${item.airings} airings` : ''}`
      : `${item.title} — result unavailable`);
    if (items.length > limit) shown.push(`+ ${items.length - limit} more program title${items.length - limit === 1 ? '' : 's'}`);
    return shown;
  }

  function analysisProgramTooltip(analysis, title = '', detail = '') {
    return {
      title: title || A.text(analysis?.schedule?.title || 'Fundraiser'),
      detail,
      lines: programTooltipLinesForRows(analysis?.placementRows || [])
    };
  }

  function aggregateProgramTooltip(analyses = [], title = '', detail = '', rowFilter = null) {
    const rows = (analyses || []).flatMap((analysis) => (analysis?.placementRows || []).filter((row) => !rowFilter || rowFilter(row, analysis)));
    return { title, detail, lines: programTooltipLinesForRows(rows) };
  }

  function historicalEventAnnotationsForDates(dateValues = []) {
    const times = (dateValues || []).map((value) => A.parseDate(value)?.getTime()).filter(Number.isFinite);
    if (times.length < 2) return [];
    const min = Math.min(...times);
    const max = Math.max(...times);
    return HISTORICAL_EVENT_ANNOTATIONS.filter((item) => {
      if (item.type === 'band') {
        const start = A.parseDate(item.start)?.getTime();
        const end = A.parseDate(item.end)?.getTime();
        return Number.isFinite(start) && Number.isFinite(end) && end >= min && start <= max;
      }
      const date = A.parseDate(item.date)?.getTime();
      return Number.isFinite(date) && date >= min && date <= max;
    });
  }

  function linearTrend(values = []) {
    const points = values.map((value, index) => ({ x: index, y: Number(value) })).filter((point) => Number.isFinite(point.y));
    if (points.length < 2) return { values: values.map(() => null), slope: 0, intercept: 0, r2: 0, n: points.length };
    const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
    const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
    const ssX = points.reduce((sum, point) => sum + ((point.x - meanX) ** 2), 0);
    const slope = ssX ? points.reduce((sum, point) => sum + ((point.x - meanX) * (point.y - meanY)), 0) / ssX : 0;
    const intercept = meanY - (slope * meanX);
    const predicted = values.map((_value, index) => intercept + (slope * index));
    const ssTot = points.reduce((sum, point) => sum + ((point.y - meanY) ** 2), 0);
    const ssRes = points.reduce((sum, point) => sum + ((point.y - (intercept + (slope * point.x))) ** 2), 0);
    const r2 = ssTot ? Math.max(0, Math.min(1, 1 - (ssRes / ssTot))) : 1;
    return { values: predicted, slope, intercept, r2, n: points.length };
  }

  function startBucketForRow(row = {}) {
    if (!Number.isFinite(Number(row.startMinutes))) return null;
    const normalized = ((Number(row.startMinutes) % 1440) + 1440) % 1440;
    return Math.floor(normalized / 30) * 30;
  }

  function distributorKeyForRow(row = {}) {
    const distributor = A.text(row.distributor || 'Unknown').toUpperCase();
    return distributor === 'EPS TV' ? 'EPS' : (distributor || 'UNKNOWN');
  }

  function historicalDimensionMatchesRow(row = {}, dimension = '', key = '') {
    if (dimension === 'topic') return A.lookupKey(row.topic || 'Uncategorized') === A.lookupKey(key);
    if (dimension === 'subtopic') return A.lookupKey(row.secondary || 'Unspecified') === A.lookupKey(key);
    if (dimension === 'startTime') return startBucketForRow(row) === Number(key);
    if (dimension === 'weekpart') return A.lookupKey(weekpartForDate(row.dateKey)) === A.lookupKey(key);
    if (dimension === 'daypart') return A.lookupKey(row.daypart || 'Unknown') === A.lookupKey(key);
    if (dimension === 'breakType') return A.lookupKey(row.liveBreak ? 'Live break' : 'Pre-recorded break') === A.lookupKey(key);
    if (dimension === 'distributor') return A.lookupKey(distributorKeyForRow(row)) === A.lookupKey(key);
    return false;
  }

  function historicalContributingRows(analyses = [], dimension = '', key = '') {
    const rows = [];
    (analyses || []).forEach((analysis) => {
      const matching = (analysis?.placementRows || []).filter((row) => row?.countsTowardScheduleMinutes !== false && !row?.unmatchedImported && historicalDimensionMatchesRow(row, dimension, key));
      if (!matching.length) return;
      if (!matching.every((row) => row?.known && !row?.durationMissing && Number(row?.minutes) > 0)) return;
      rows.push(...matching);
    });
    return rows;
  }

  function historicalRankingTooltip(analyses = [], dimension = '', row = {}) {
    const contributing = historicalContributingRows(analyses, dimension, row.key);
    return {
      title: historicalKeyLabel(dimension, row.key),
      detail: `${money(row.medianDollarsPerHour)}/hr median · ${count(row.rateAirings)} rate-valid airings · ${count(row.fundraisers)} fundraisers · ${count(row.titles)} titles`,
      lines: programTooltipLinesForRows(contributing)
    };
  }

  function dailyComparisonChart(analyses, aligned) {
    return lineChartSvg({
      labels: aligned.map((entry) => entry.label.title),
      series: analyses.map((analysis, analysisIndex) => ({
        label: analysis.schedule.title,
        values: aligned.map((entry) => entry.days?.[analysisIndex] ? Number(entry.days[analysisIndex].dollars || 0) : null),
        tooltips: aligned.map((entry) => {
          const day = entry.days?.[analysisIndex] || null;
          if (!day) return null;
          return {
            title: `${formatDate(day.date)} · ${entry.label.title}`,
            detail: `${money(day.dollars)} Broadcast · Regional ${weatherLine(day)}`,
            lines: programResultsForFundraiserDay(analysis, day).map((item) => item.known
              ? `${item.title} — ${money(item.dollars)}`
              : `${item.title} — result unavailable`)
          };
        })
      })),
      ariaLabel: 'Broadcast dollars by corresponding fundraiser day',
      className: 'daily-comparison-chart',
      legendTop: true
    });
  }

  function dailyMatrix(analyses) {
    const aligned = A.alignedDailyRows(analyses);
    const head = analyses.map((analysis) => `<th>${fundraiserColumnHeading(analysis)}</th>`).join('');
    const body = aligned.map((entry) => `
      <tr>
        <th><strong>${escapeHtml(entry.label.title)}</strong><small>${escapeHtml(entry.label.detail)}</small></th>
        ${entry.days.map((day) => {
          if (!day) return '<td class="muted-cell">—</td>';
          return `<td class="day-cell"><strong>${escapeHtml(money(day.dollarsPerHour))}/hr</strong><span>${escapeHtml(formatDate(day.date))} · ${escapeHtml(hours(day.minutes))}${escapeHtml(rateBaseSuffix(day.rateMinutes, day.minutes))}</span><small>${escapeHtml(money(day.dollars))} · ${escapeHtml(count(day.pledges))} pledges</small><small>Regional weather ${escapeHtml(weatherLine(day))}</small></td>`;
        }).join('')}
      </tr>`).join('');
    return `<section class="sheet-section daily-matrix"><div class="section-heading"><div><h2>Corresponding fundraiser days</h2><p>Days align by fundraiser sequence around the first Saturday. The graph compares Broadcast dollars; the table adds $/hour, pledge hours, pledges, and regional pledge-window weather.</p></div></div>${dailyComparisonChart(analyses, aligned)}<div class="table-scroll"><table><thead><tr><th>Fundraiser day</th>${head}</tr></thead><tbody>${body || '<tr><td colspan="6">No comparable fundraiser days.</td></tr>'}</tbody></table></div></section>`;
  }

  function topicProgramTitles(analysis, topic) {
    const titles = [];
    const seen = new Set();
    (analysis?.placementRows || []).forEach((row) => {
      if (A.lookupKey(row.topic) !== A.lookupKey(topic)) return;
      const title = A.text(row.title || row.plannedTitle || '');
      const key = title.toLowerCase();
      if (!title || seen.has(key)) return;
      seen.add(key);
      titles.push(title);
    });
    return titles;
  }

  function recurringProgramKeys(analyses) {
    const counts = new Map();
    analyses.forEach((analysis) => {
      const seenThisFundraiser = new Set();
      (analysis?.placementRows || []).forEach((row) => {
        const title = A.text(row.title || row.plannedTitle || '');
        const key = title.toLowerCase();
        if (!key || seenThisFundraiser.has(key)) return;
        seenThisFundraiser.add(key);
        counts.set(key, (counts.get(key) || 0) + 1);
      });
    });
    return new Set([...counts.entries()].filter(([_key, value]) => value >= 2).map(([key]) => key));
  }

  function topicProgramMarkup(analysis, topic, recurringKeys = new Set()) {
    return topicProgramTitles(analysis, topic).map((title) => {
      const escaped = escapeHtml(title);
      return recurringKeys.has(title.toLowerCase()) ? `<strong>${escaped}</strong>` : escaped;
    }).join(' · ');
  }

  function topicComparisonChart(analyses, rows) {
    return barChartSvg({
      labels: rows.map((row) => row.key),
      series: analyses.map((analysis, analysisIndex) => ({
        label: analysis.schedule.title,
        values: rows.map((row) => row.isNonSpecific
          ? Number(row.values?.[analysisIndex]?.dollars || 0)
          : (Number(row.values?.[analysisIndex]?.scheduled || 0) > 0 ? Number(row.values[analysisIndex].dollars || 0) : 0)),
        tooltips: rows.map((row) => {
          const value = row.values?.[analysisIndex] || null;
          if (row.isNonSpecific || !(Number(value?.scheduled || 0) > 0)) return null;
          return aggregateProgramTooltip(
            [analysis],
            `${analysis.schedule.title} · ${row.key}`,
            `${money(value.dollars)} Broadcast · ${count(value.pledges)} pledges · ${count(value.scheduled)} airings`,
            (placement) => A.lookupKey(placement.topic) === A.lookupKey(row.key)
          );
        })
      })),
      ariaLabel: 'Broadcast dollars by topic and non-specific giving across selected fundraisers',
      className: 'topic-comparison-chart',
      yLabel: 'Broadcast dollars'
    });
  }

  function topicIncomeDenominator(analysis = {}) {
    const topicDollars = [...(analysis.topics?.values?.() || [])].reduce((sum, item) => sum + Number(item.dollars || 0), 0);
    return topicDollars + Number(nonSpecificSummary(analysis).dollars || 0);
  }

  function comparisonTopicMatrix(analyses) {
    const rows = A.topicComparisonRows(analyses);
    const nonSpecific = {
      key: 'Non-Specific Pledges',
      isNonSpecific: true,
      values: analyses.map((analysis) => {
        const summary = nonSpecificSummary(analysis);
        return { dollars: summary.dollars, pledges: summary.pledges, rows: summary.rows, scheduled: 0, minutes: 0, rateMinutes: 0, share: 0 };
      })
    };
    if (nonSpecific.values.some((value) => Number(value.dollars || 0) > 0 || Number(value.pledges || 0) > 0 || Number(value.rows || 0) > 0)) rows.push(nonSpecific);
    const head = analyses.map((analysis) => `<th>${fundraiserColumnHeading(analysis)}</th>`).join('');
    const recurringKeys = recurringProgramKeys(analyses);
    const body = rows.map((row) => `
      <tr>
        <th class="topic-label"><strong>${escapeHtml(row.key)}</strong></th>
        ${row.values.map((value, analysisIndex) => {
          const analysis = analyses[analysisIndex];
          const incomeBase = topicIncomeDenominator(analysis);
          const incomeShare = incomeBase > 0 ? Math.max(0, Math.min(100, (Number(value.dollars || 0) / incomeBase) * 100)) : 0;
          if (row.isNonSpecific) {
            if (!(Number(value.rows || 0) > 0 || Number(value.dollars || 0) > 0 || Number(value.pledges || 0) > 0)) return '<td class="muted-cell">—</td>';
            return `<td class="topic-cell non-specific-topic"><div class="topic-performance-line"><strong>Not applicable</strong><span>Hours N/A</span><span>Income ${incomeShare.toFixed(0)}%</span></div><small>${escapeHtml(money(value.dollars))} · ${escapeHtml(count(value.pledges))} pledges · not tied to a specific program</small></td>`;
          }
          if (!(Number(value.scheduled || 0) > 0)) return '<td class="muted-cell">—</td>';
          const hoursShare = Math.max(0, Math.min(100, Number(value.share || 0) * 100));
          const programs = topicProgramMarkup(analysis, row.key, recurringKeys);
          const rateBase = rateBaseSuffix(value.rateMinutes, value.minutes);
          return `<td class="topic-cell"><div class="topic-performance-line"><strong>${escapeHtml(money(value.dollarsPerHour))}/hr</strong><span>Hours ${hoursShare.toFixed(0)}%</span><span>Income ${incomeShare.toFixed(0)}%</span></div><small>${escapeHtml(hours(value.minutes))}${escapeHtml(rateBase)} · ${escapeHtml(money(value.dollars))} · ${escapeHtml(count(value.pledges))} pledges · ${escapeHtml(count(value.scheduled))} airings</small>${programs ? `<small class="topic-programs">${programs}</small>` : ''}</td>`;
        }).join('')}
      </tr>`).join('');
    const durationCopy = analyses.some((analysis) => meaningfulMissingDurationRows(analysis).length)
      ? 'Programs excluded from $/hour because duration is unavailable are named in the Duration coverage note above. '
      : '';
    return `<section class="sheet-section topic-matrix"><div class="section-heading"><div><h2>Topic airtime & performance</h2><p>${durationCopy}Non-Specific Pledges are shown as their own giving category; because those donations are not tied to a program, airtime and $/hour are not applicable. Income % includes Non-Specific Pledges in the giving-category denominator. Programs shown in bold aired in two or more selected fundraisers.</p></div></div>${topicComparisonChart(analyses, rows)}<div class="table-scroll"><table><thead><tr><th>Topic / giving category</th>${head}</tr></thead><tbody>${body || '<tr><td>No topic data.</td></tr>'}</tbody></table></div></section>`;
  }

  function durationNoticeSection(analyses) {
    const notices = [];
    const durationText = durationCoverageText(analyses);
    const attributionText = attributionCoverageText(analyses);
    if (durationText) notices.push(`<div class="data-quality-note"><strong>Duration coverage:</strong> ${escapeHtml(durationText)}</div>`);
    if (attributionText) notices.push(`<div class="data-quality-note"><strong>Topic attribution:</strong> ${escapeHtml(attributionText)}</div>`);
    return notices.join('');
  }

  async function renderComparisonReport() {
    const analyses = selectedComparisonAnalyses();
    if (analyses.length < 2 || analyses.length > 8) {
      $('#report-output').innerHTML = `<div class="report-empty"><strong>Select 2–8 fundraisers.</strong><span>${analyses.length} selected.</span></div>`;
      return;
    }
    if (!(await ensureDurationDecision(analyses))) return;
    const render = () => `<article class="one-sheet comparison-sheet">${comparisonHeader(analyses)}${durationNoticeSection(analyses)}${metricMatrix(analyses)}${dailyMatrix(analyses)}${comparisonTopicMatrix(analyses)}<footer class="sheet-footer">Whole-fundraiser Broadcast $/pledge hour uses all Broadcast dollars over saved pledge hours. Program/topic $/hour excludes unknown results and airings with missing duration from both numerator and denominator; Non-Specific Pledges are also excluded from program/topic attribution but remain in factual Broadcast totals. Rate-eligible hours show the program-attributed denominator. Online and Mail are included only in the comparable-total row when tracked for every selected fundraiser. Regional weather averages available Ironwood, Houghton, Marquette, Escanaba, and Sault Ste. Marie observations during each pledge window.</footer></article>`;
    $('#report-output').innerHTML = render();
    bindChartTooltips($('#report-output'));
    await ensureWeatherForAnalyses(analyses);
    $('#report-output').innerHTML = render();
    bindChartTooltips($('#report-output'));
  }

  async function initComparison() {
    document.title = 'WNMU Fundraiser Comparison Report';
    $('#report-page-title').textContent = 'Fundraiser Comparison';
    $('#report-page-subtitle').textContent = 'Retrospective comparison of 2–8 fundraiser periods';
    const params = new URLSearchParams(window.location.search);
    const requestedSeason = params.get('season');
    state.season = requestedSeason && (requestedSeason === 'all' || seasonsAvailable().includes(requestedSeason)) ? requestedSeason : defaultSeason();
    const allowed = new Set(comparisonSchedules().map(schedule => schedule.id));
    state.selectedIds = new Set(params.getAll('fundraiser').filter(id => allowed.has(id)).slice(0,8));
    ensureDefaultComparisonSelection();
    renderComparisonControls();
    await renderComparisonReport();
  }

  function renderFundraiserControls() {
    const options = state.schedules.map((schedule) => `<option value="${escapeHtml(schedule.id)}" ${state.activeFundraiserId === schedule.id ? 'selected' : ''}>${escapeHtml(scheduleOptionLabel(schedule))}</option>`).join('');
    $('#report-controls').innerHTML = `<div class="report-control-row"><label class="report-field report-field-grow"><span>Fundraiser</span><select id="report-fundraiser">${options}</select></label><button type="button" class="report-button" id="report-print">Print report</button></div>`;
    $('#report-fundraiser')?.addEventListener('change', (event) => {
      state.activeFundraiserId = event.target.value || '';
      void renderFundraiserReport();
    });
    $('#report-print')?.addEventListener('click', () => window.print());
  }

  function fundraiserSummary(analysis) {
    const schedule = analysis.schedule;
    const firstSaturday = A.firstSaturdayAnchor(analysis);
    return `<header class="sheet-title"><div><div class="report-kicker">WNMU-TV PBS pledge analysis</div><h1>${escapeHtml(schedule.title)}</h1><p>${escapeHtml(formatDate(schedule.startDate))}–${escapeHtml(formatDate(schedule.endDate))}${firstSaturday ? ` · First Saturday ${escapeHtml(formatDate(firstSaturday))}` : ''}</p></div><div class="sheet-stamp">Fundraiser Performance Summary</div></header>
      <section class="fundraiser-kpis">
        <div><span>Broadcast $</span><strong>${escapeHtml(money(analysis.broadcastDollars))}</strong></div>
        <div><span>Pledge hours</span><strong>${escapeHtml(hours(analysis.scheduledMinutes))}</strong><small>${escapeHtml(hours(analysis.rateEligibleMinutes))} rate base</small></div>
        <div><span>Broadcast $ / pledge hour</span><strong>${escapeHtml(money(rateForAnalysis(analysis)))}</strong></div>
        <div><span>Pledges</span><strong>${escapeHtml(count(analysis.pledges))}</strong></div>
        <div><span>Pledges / hour</span><strong>${escapeHtml(count(pledgeRateForAnalysis(analysis), 2))}</strong></div>
        <div><span>$ / pledge</span><strong>${escapeHtml(money(A.dollarsPerPledge(analysis.broadcastDollars, analysis.pledges)))}</strong></div>
        <div><span>Online $</span><strong>${analysis.onlineTracked ? escapeHtml(money(analysis.onlineDollars)) : 'Not tracked'}</strong></div>
        <div><span>Mail $</span><strong>${analysis.mailTracked ? escapeHtml(money(analysis.mailDollars)) : 'N/A'}</strong></div>
      </section>`;
  }

  function dailyIncomeChart(analysis) {
    const days = A.calendarDays(analysis);
    return `<section class="sheet-section income-curve"><div class="section-heading"><div><h2>Income across the fundraiser</h2><p>Daily Broadcast dollars across the fundraiser.</p></div></div>${incomeBarChartSvg(days, analysis)}</section>`;
  }

  function fundraiserAirSchedule(analysis) {
    const rows = [...(analysis?.placementRows || [])]
      .filter((row) => A.text(row?.dateKey) && !rowIsNonSpecific(row))
      .sort((a, b) => A.text(a.dateKey).localeCompare(A.text(b.dateKey)) || Number(a.startMinutes || 0) - Number(b.startMinutes || 0));
    const body = rows.map((row) => {
      const title = A.text(row.title || row.plannedTitle || 'Untitled program');
      const known = Boolean(row.known);
      return `<tr><td>${escapeHtml(formatDate(row.dateKey))}</td><th class="program-result-title">${escapeHtml(title)}</th><td>${escapeHtml(formatTime(row.startMinutes))}</td><td>${known ? escapeHtml(count(row.pledges)) : '<span class="muted-cell">—</span>'}</td><td class="${known ? 'metric-primary' : 'muted-cell'}">${known ? escapeHtml(money(row.dollars)) : '—'}</td></tr>`;
    }).join('');
    return `<section class="sheet-section fundraiser-air-schedule"><div class="section-heading"><div><h2>Airing schedule & results</h2><p>Date, title, start time, pledges, and Broadcast income for each program airing.</p></div></div><div class="table-scroll"><table><thead><tr><th>Date</th><th>Title</th><th>Start time</th><th>Pledges</th><th>Income</th></tr></thead><tbody>${body || '<tr><td colspan="5">No program airings are recorded for this fundraiser.</td></tr>'}</tbody></table></div></section>`;
  }

  function fundraiserDailyTable(analysis) {
    const days = A.calendarDays(analysis);
    const rows = days.map((day) => {
      const timeRange = `${formatTime(day.startMinutes)}–${formatTime(day.endMinutes)}`;
      const weekend = day.weekday === 'Saturday' || day.weekday === 'Sunday';
      const rateBase = Math.abs(Number(day.rateMinutes || 0) - Number(day.minutes || 0)) >= 0.5
        ? `<small>${escapeHtml(hours(day.rateMinutes))} rate base</small>`
        : '';
      return `<tr class="${weekend ? 'weekend-row' : ''}"><th><strong>${escapeHtml(day.weekday)}</strong><small>${escapeHtml(formatDate(day.date))} · ${escapeHtml(timeRange)}</small></th><td>${escapeHtml(hours(day.minutes))}${rateBase}</td><td>${escapeHtml(money(day.dollars))}</td><td class="metric-primary">${escapeHtml(money(day.dollarsPerHour))}/hr</td><td>${escapeHtml(count(day.pledges))}</td><td>${escapeHtml(count(day.pledgesPerHour, 2))}</td><td>${escapeHtml(weatherLine(day))}</td></tr>`;
    }).join('');
    return `<section class="sheet-section fundraiser-days"><h2>Day-by-day operating results</h2><div class="table-scroll"><table><thead><tr><th>Day</th><th>Hours</th><th>Broadcast $</th><th>$/hr</th><th>Pledges</th><th>Pledges/hr</th><th>Regional weather</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  }

  function programResultsTable(analysis) {
    const rows = A.programResultsRows(analysis).filter((row) => !isNonSpecificLabel(row.title) && !isNonSpecificLabel(row.topic));
    const body = rows.map((row) => `
      <tr>
        <th class="program-result-title"><strong>${escapeHtml(row.title)}</strong><small>${escapeHtml(count(row.airings))} airing${row.airings === 1 ? '' : 's'}</small></th>
        <td>${escapeHtml(row.topic || 'Uncategorized')}</td>
        <td>${escapeHtml(row.lengthLabel)}</td>
        <td class="metric-primary">${escapeHtml(money(row.dollars))}</td>
        <td>${row.rateMinutes > 0 ? `${escapeHtml(money(row.dollarsPerHour))}/hr` : '<span class="missing-rate">N/A</span>'}</td>
        <td>${escapeHtml(count(row.pledges))}</td>
      </tr>`).join('');
    return `<section class="sheet-section program-results"><div class="section-heading"><div><h2>Program results</h2><p>One entry per title, ranked by total Broadcast dollars earned during this fundraiser.</p></div></div><div class="table-scroll"><table><thead><tr><th>Program</th><th>Topic</th><th>Length</th><th>Broadcast $</th><th>$/hr</th><th>Pledges</th></tr></thead><tbody>${body || '<tr><td colspan="6">No program results are available.</td></tr>'}</tbody></table></div></section>`;
  }

  function singleTopicSummary(analysis) {
    const rows = A.topicComparisonRows([analysis])
      .map((row) => ({ row, value: row.values[0] }))
      .filter((item) => Number(item.value.scheduled || 0) > 0)
      .sort((a, b) => b.value.dollarsPerHour - a.value.dollarsPerHour || b.value.dollars - a.value.dollars || a.row.key.localeCompare(b.row.key));
    const nonSpecific = nonSpecificSummary(analysis);
    const totalTopicIncome = rows.reduce((sum, item) => sum + Number(item.value.dollars || 0), 0) + Number(nonSpecific.dollars || 0);
    const topicBody = rows.map(({ row, value }) => {
      const incomeShare = totalTopicIncome > 0 ? Number(value.dollars || 0) / totalTopicIncome : 0;
      const programs = topicProgramMarkup(analysis, row.key);
      const rateBase = rateBaseSuffix(value.rateMinutes, value.minutes);
      return `<tr><th>${escapeHtml(row.key)}</th><td><strong>${escapeHtml(money(value.dollars))} / ${escapeHtml(money(value.dollarsPerHour))}/hr / ${escapeHtml(percent(incomeShare))} income</strong><span>${escapeHtml(hours(value.minutes))}${escapeHtml(rateBase)} / ${escapeHtml(percent(value.share))} / ${escapeHtml(count(value.scheduled))} airings</span>${programs ? `<small class="topic-programs">${programs}</small>` : ''}</td></tr>`;
    }).join('');
    const nonSpecificBody = nonSpecific.rows || nonSpecific.dollars || nonSpecific.pledges
      ? `<tr class="non-specific-topic"><th>Non-Specific Pledges</th><td><strong>${escapeHtml(money(nonSpecific.dollars))} / ${escapeHtml(percent(totalTopicIncome > 0 ? nonSpecific.dollars / totalTopicIncome : 0))} income</strong><span>No program airtime · $/hour N/A · ${escapeHtml(count(nonSpecific.pledges))} pledges</span></td></tr>`
      : '';
    const body = `${topicBody}${nonSpecificBody}`;
    return `<section class="sheet-section topic-summary"><div class="section-heading"><div><h2>Topic airtime & performance</h2><p>Program topics are ranked by Broadcast $/hour. Non-Specific Pledges appear as a separate giving category with no program airtime or $/hour.</p></div></div><div class="table-scroll"><table><thead><tr><th>Topic / giving category</th><th>Fundraiser result</th></tr></thead><tbody>${body || '<tr><td colspan="2">No topic data.</td></tr>'}</tbody></table></div></section>`;
  }

  function fiscalYearToDateSection(analysis, history = []) {
    const asOf = A.parseDate(analysis?.schedule?.endDate || analysis?.schedule?.startDate);
    if (!asOf) return '';
    const calendarYear = asOf.getFullYear();
    const fiscalStartYear = asOf.getMonth() >= 6 ? calendarYear : calendarYear - 1;
    const fiscalEndYear = fiscalStartYear + 1;
    const fiscalStart = `${fiscalStartYear}-07-01`;
    const asOfKey = A.dateKey ? A.dateKey(asOf) : `${asOf.getFullYear()}-${String(asOf.getMonth() + 1).padStart(2, '0')}-${String(asOf.getDate()).padStart(2, '0')}`;
    const included = history.filter((item) => {
      const start = A.text(item.schedule?.startDate || '');
      const end = A.text(item.schedule?.endDate || start);
      return start && end && end >= fiscalStart && start <= asOfKey && end <= asOfKey;
    });
    if (!included.length) return '';
    const broadcast = included.reduce((sum, item) => sum + Number(item.broadcastDollars || 0), 0);
    const pledges = included.reduce((sum, item) => sum + Number(item.pledges || 0), 0);
    const minutes = included.reduce((sum, item) => sum + Number(item.scheduledMinutes || 0), 0);
    const rate = minutes > 0 ? A.dollarsPerHour(broadcast, minutes) : 0;
    const pledgeRate = minutes > 0 ? A.pledgesPerHour(pledges, minutes) : 0;
    const gift = pledges > 0 ? A.dollarsPerPledge(broadcast, pledges) : 0;
    const topics = rankingRows(included, 'topic', { minAirings: 1, minFundraisers: 1, minTitles: 1 }).slice(0, 3);
    return `<section class="sheet-section fiscal-ytd"><div class="section-heading"><div><h2>Fiscal Year to Date | FY${escapeHtml(fiscalEndYear)}</h2><p>${escapeHtml(formatDate(fiscalStart))} through ${escapeHtml(formatDate(asOfKey))}. Only completed factual fundraiser results through the selected fundraiser are included.</p></div></div>
      <section class="fundraiser-kpis fiscal-ytd-kpis">
        <div><span>Fundraisers</span><strong>${escapeHtml(count(included.length))}</strong></div>
        <div><span>Broadcast $</span><strong>${escapeHtml(money(broadcast))}</strong></div>
        <div><span>Pledge hours</span><strong>${escapeHtml(hours(minutes))}</strong></div>
        <div><span>Broadcast $ / pledge hour</span><strong>${escapeHtml(money(rate))}</strong></div>
        <div><span>Pledges</span><strong>${escapeHtml(count(pledges))}</strong></div>
        <div><span>Pledges / hour</span><strong>${escapeHtml(count(pledgeRate, 2))}</strong></div>
        <div><span>$ / pledge</span><strong>${escapeHtml(money(gift))}</strong></div>
      </section>
      ${topics.length ? `<p class="fiscal-ytd-note"><strong>Leading YTD topics by fundraiser-balanced $/hour:</strong> ${topics.map((row) => `${escapeHtml(row.key)} ${escapeHtml(money(row.medianDollarsPerHour))}/hr`).join(' · ')}</p>` : ''}
    </section>`;
  }

  async function renderFundraiserReport() {
    const schedule = state.schedules.find((item) => item.id === state.activeFundraiserId) || defaultReportSchedule();
    if (!schedule) {
      $('#report-output').innerHTML = '<div class="report-empty">No saved fundraisers are available.</div>';
      return;
    }
    state.activeFundraiserId = schedule.id;
    const analysis = analysisFor(schedule);
    if (!(await ensureDurationDecision([analysis]))) return;
    const history = allHistoricalAnalyses();
    const render = () => `<article class="one-sheet fundraiser-sheet">${fundraiserSummary(analysis)}${durationNoticeSection([analysis])}${fundraiserVisualOverview(analysis, history)}${fundraiserHistoricalContext(analysis, history)}${fiscalYearToDateSection(analysis, history)}${fundraiserAirSchedule(analysis)}${fundraiserDailyTable(analysis)}${programResultsTable(analysis)}${singleTopicSummary(analysis)}<footer class="sheet-footer">Program, daily, and topic $/hour use only observations with known results and valid duration; the displayed rate base identifies the denominator when it differs from scheduled pledge hours. Historical context uses fundraiser-balanced comparisons and excludes the selected fundraiser from its baseline when prior history is available. Fiscal YTD uses the July 1–June 30 WNMU fiscal calendar and includes only completed factual results through the selected fundraiser. Non-Specific Pledges are not treated as incomplete program/topic data. Start-time performance is reserved for historical analytics where sufficient sample size can be required. Regional weather averages available Ironwood, Houghton, Marquette, Escanaba, and Sault Ste. Marie observations during each pledge window.</footer></article>`;
    $('#report-output').innerHTML = render();
    bindChartTooltips($('#report-output'));
    await ensureWeatherForAnalyses([analysis]);
    $('#report-output').innerHTML = render();
    bindChartTooltips($('#report-output'));
  }

  async function initFundraiser() {
    document.title = 'WNMU Fundraiser Performance Summary';
    $('#report-page-title').textContent = 'Fundraiser Performance Summary';
    $('#report-page-subtitle').textContent = 'One fundraiser, from first pledge hour to last';
    const requested = new URLSearchParams(window.location.search).get('fundraiser');
    state.activeFundraiserId = state.schedules.find(schedule => schedule.id === requested)?.id || defaultReportSchedule()?.id || '';
    renderFundraiserControls();
    await renderFundraiserReport();
  }

  function allHistoricalAnalyses() {
    return state.schedules.filter(scheduleHasImportedResults).map(analysisFor).filter(Boolean);
  }

  function historicalDateBounds() {
    const analyses = allHistoricalAnalyses();
    const starts = analyses.map((analysis) => A.text(analysis.schedule?.startDate || '')).filter(Boolean).sort();
    const ends = analyses.map((analysis) => A.text(analysis.schedule?.endDate || analysis.schedule?.startDate || '')).filter(Boolean).sort();
    return { min: starts[0] || '', max: ends.slice(-1)[0] || '' };
  }

  function setHistoricalRange(startDate = '', endDate = '') {
    const bounds = historicalDateBounds();
    state.historicalStartDate = A.text(startDate || bounds.min);
    state.historicalEndDate = A.text(endDate || bounds.max);
    const start = $('#historical-start-date');
    const end = $('#historical-end-date');
    if (start) start.value = state.historicalStartDate;
    if (end) end.value = state.historicalEndDate;
    void renderHistoricalReport();
  }

  function historicalControls() {
    const bounds = historicalDateBounds();
    if (!state.historicalStartDate) state.historicalStartDate = bounds.min;
    if (!state.historicalEndDate) state.historicalEndDate = bounds.max;
    const currentYear = A.parseDate(bounds.max)?.getFullYear() || new Date().getFullYear();
    const fiveYearStart = `${Math.max(1900, currentYear - 4)}-01-01`;
    const seasonOptions = ['all', ...HISTORICAL_SEASONS].map((season) => `<option value="${escapeHtml(season)}" ${state.historicalSeason === season ? 'selected' : ''}>${season === 'all' ? 'All seasons' : escapeHtml(season)}</option>`).join('');
    $('#report-controls').innerHTML = `<div class="report-control-row historical-range-controls">
      <div class="historical-control-copy"><strong>Historical analysis range</strong><span>Every chart, median, and evidence threshold is recalculated from only the selected dates and season.</span></div>
      <label class="report-field"><span>Start date</span><input type="date" id="historical-start-date" min="${escapeHtml(bounds.min)}" max="${escapeHtml(bounds.max)}" value="${escapeHtml(state.historicalStartDate)}"></label>
      <label class="report-field"><span>End date</span><input type="date" id="historical-end-date" min="${escapeHtml(bounds.min)}" max="${escapeHtml(bounds.max)}" value="${escapeHtml(state.historicalEndDate)}"></label>
      <label class="report-field"><span>Season</span><select id="historical-season">${seasonOptions}</select></label>
      <div class="historical-range-presets">
        <button type="button" class="report-button" data-history-range="all">All history</button>
        <button type="button" class="report-button" data-history-range="five">Last 5 years</button>
        <button type="button" class="report-button" data-history-range="pre">Pre-COVID</button>
        <button type="button" class="report-button" data-history-range="post">Post-COVID</button>
      </div>
      <button type="button" class="report-button" id="report-print">Print report</button>
    </div>`;
    $('#historical-start-date')?.addEventListener('change', (event) => { state.historicalStartDate = event.target.value || bounds.min; void renderHistoricalReport(); });
    $('#historical-end-date')?.addEventListener('change', (event) => { state.historicalEndDate = event.target.value || bounds.max; void renderHistoricalReport(); });
    $('#historical-season')?.addEventListener('change', (event) => { state.historicalSeason = event.target.value || 'all'; void renderHistoricalReport(); });
    $$('[data-history-range]').forEach((button) => button.addEventListener('click', () => {
      const preset = button.dataset.historyRange;
      if (preset === 'all') setHistoricalRange(bounds.min, bounds.max);
      else if (preset === 'five') setHistoricalRange(fiveYearStart < bounds.min ? bounds.min : fiveYearStart, bounds.max);
      else if (preset === 'pre') setHistoricalRange(bounds.min, '2019-12-31' < bounds.max ? '2019-12-31' : bounds.max);
      else if (preset === 'post') setHistoricalRange('2022-01-01' > bounds.min ? '2022-01-01' : bounds.min, bounds.max);
    }));
    $('#report-print')?.addEventListener('click', () => window.print());
  }

  function historicalAnalyses() {
    const start = A.text(state.historicalStartDate || '');
    const end = A.text(state.historicalEndDate || '');
    const season = A.text(state.historicalSeason || 'all');
    return allHistoricalAnalyses().filter((analysis) => {
      const scheduleStart = A.text(analysis.schedule?.startDate || '');
      const scheduleEnd = A.text(analysis.schedule?.endDate || scheduleStart);
      const inDateRange = (!start || scheduleEnd >= start) && (!end || scheduleStart <= end);
      const inSeason = season === 'all' || historicalSeasonBucket(analysis) === season;
      return inDateRange && inSeason;
    });
  }

  function historicalHeader(analyses) {
    const years = analyses.map((analysis) => Number(analysis.schedule?.year || 0)).filter(Boolean);
    const totalBroadcast = analyses.reduce((sum, analysis) => sum + Number(analysis.broadcastDollars || 0), 0);
    const totalMinutes = analyses.reduce((sum, analysis) => sum + Number(analysis.scheduledMinutes || 0), 0);
    const totalAirings = analyses.reduce((sum, analysis) => sum + Number(analysis.scheduled || 0), 0);
    return `<header class="sheet-title"><div><div class="report-kicker">WNMU-TV PBS historical pledge analysis</div><h1>Historical Fundraiser Analytics</h1><p>${years.length ? `${Math.min(...years)}–${Math.max(...years)} · ` : ''}${escapeHtml(count(analyses.length))} fundraisers · ${escapeHtml(count(totalAirings))} scheduled pledge airings</p></div><div class="sheet-stamp">${escapeHtml(money(totalBroadcast))} Broadcast · ${escapeHtml(hours(totalMinutes))} known pledge hours</div></header>`;
  }

  function historicalKeyLabel(dimension, key) {
    if (dimension === 'startTime') return formatTime(Number(key));
    return String(key || 'Unknown');
  }

  function historicalRankingTable(analyses, dimension, title, description, options = {}) {
    const rows = A.historicalRanking(analyses, dimension, options);
    const medianHeading = 'Median fundraiser $/hr';
    const averageHeading = 'Avg fundraiser $/hr';
    const body = rows.map((row) => `<tr><th>${escapeHtml(historicalKeyLabel(dimension, row.key))}</th><td class="metric-primary">${escapeHtml(money(row.medianDollarsPerHour))}/hr</td><td>${escapeHtml(money(row.averageDollarsPerHour))}/hr</td><td>${escapeHtml(money(row.broadcastDollars))}</td><td>${escapeHtml(count(row.rateAirings))}</td><td>${escapeHtml(count(row.fundraisers))}</td><td>${escapeHtml(count(row.titles))}</td></tr>`).join('');
    return `<section class="sheet-section historical-ranking"><div class="section-heading"><div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(description)}</p></div></div><div class="table-scroll"><table><thead><tr><th>Group</th><th>${escapeHtml(medianHeading)}</th><th>${escapeHtml(averageHeading)}</th><th>Broadcast $</th><th>Rate airings</th><th>Fundraisers</th><th>Titles</th></tr></thead><tbody>${body || '<tr><td colspan="7">No categories meet the evidence threshold.</td></tr>'}</tbody></table></div></section>`;
  }

  function historicalSeasonTable(analyses) {
    return historicalRankingTable(
      analyses,
      'season',
      'Performance by fundraiser season',
      'Each fundraiser contributes one $/pledge-hour observation. Median and average therefore describe the typical fundraiser in that season, not the typical individual program airing.',
      { minAirings: 1, minFundraisers: 1, minTitles: 1, rateUnit: 'fundraiser' }
    );
  }

  function weekpartForDate(dateValue) {
    const date = A.parseDate(dateValue);
    if (!date) return 'Unknown';
    if (date.getDay() === 6) return 'Saturday';
    if (date.getDay() === 0) return 'Sunday';
    return 'Weekday';
  }

  function analysesForWeekpart(analyses, weekpart) {
    return analyses.map((analysis) => ({
      ...analysis,
      placementRows: (analysis.placementRows || []).filter((row) => weekpartForDate(row.dateKey) === weekpart)
    }));
  }

  function historicalStartTimeTables(analyses) {
    const description = (weekpart) => `Only schedule-reconciled ${weekpart.toLowerCase()} 30-minute start slots with at least 5 rate-valid airings, 3 fundraisers, and 3 distinct titles are shown. Each fundraiser contributes one slot-specific $/hour observation regardless of how many times that start slot occurred. Unmatched imported results remain in fundraiser totals but are excluded from performance rankings. Sparse slots are excluded rather than displayed in the ranking.`;
    return [
      historicalRankingTable(analysesForWeekpart(analyses, 'Weekday'), 'startTime', 'Weekday start-time performance', description('Weekday')),
      historicalRankingTable(analysesForWeekpart(analyses, 'Saturday'), 'startTime', 'Saturday start-time performance', description('Saturday')),
      historicalRankingTable(analysesForWeekpart(analyses, 'Sunday'), 'startTime', 'Sunday start-time performance', description('Sunday'))
    ].join('');
  }

  function medianNumber(values = []) {
    const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return 0;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function percentileForValue(values = [], target = 0) {
    const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length || !Number.isFinite(Number(target))) return null;
    const below = sorted.filter((value) => value < Number(target)).length;
    const equal = sorted.filter((value) => value === Number(target)).length;
    return Math.round(((below + (equal * 0.5)) / sorted.length) * 100);
  }

  function chronologicalAnalyses(analyses = []) {
    return [...analyses].sort((a, b) => A.text(a.schedule?.startDate || '').localeCompare(A.text(b.schedule?.startDate || '')) || A.text(a.schedule?.title || '').localeCompare(A.text(b.schedule?.title || '')));
  }

  const HISTORICAL_SEASONS = ['March', 'June', 'August', 'December', 'Special'];

  function historicalSeasonBucket(value = {}) {
    const schedule = value?.schedule || value || {};
    const season = A.text(schedule?.season || '');
    return ['March', 'June', 'August', 'December'].includes(season) ? season : 'Special';
  }

  function analysisTrendLabel(analysis) {
    const season = historicalSeasonBucket(analysis);
    const year = Number(analysis?.schedule?.year || 0) || A.parseDate(analysis?.schedule?.startDate)?.getFullYear() || '';
    return `${season} ${year}`.trim();
  }

  function compactTrendAxisLabel(analysis) {
    const season = historicalSeasonBucket(analysis);
    const year = Number(analysis?.schedule?.year || 0) || A.parseDate(analysis?.schedule?.startDate)?.getFullYear() || '';
    const shortYear = year ? `'${String(year).slice(-2)}` : '';
    if (season === 'March') return `March ${year}`.trim();
    if (season === 'June') return `J ${shortYear}`.trim();
    if (season === 'August') return `A ${shortYear}`.trim();
    if (season === 'December') return `D ${shortYear}`.trim();
    return `S ${shortYear}`.trim();
  }

  function historyYearForAnalysis(analysis = {}) {
    return Number(analysis?.schedule?.year || 0) || A.parseDate(analysis?.schedule?.startDate)?.getFullYear() || null;
  }

  function yearHistoryBands(analyses = [], bandSize = 3) {
    const ordered = chronologicalAnalyses(analyses);
    const years = ordered.map(historyYearForAnalysis).filter(Number.isFinite);
    if (!years.length) return [];
    const size = Math.max(1, Number(bandSize) || 3);
    const minYear = Math.min(...years);
    const maxYear = Math.max(...years);
    const firstStart = Math.floor(minYear / size) * size;
    const bands = [];
    for (let bandStart = firstStart; bandStart <= maxYear; bandStart += size) {
      const bandEnd = bandStart + size - 1;
      const subset = ordered.filter((analysis) => {
        const year = historyYearForAnalysis(analysis);
        return Number.isFinite(year) && year >= bandStart && year <= bandEnd;
      });
      if (subset.length) bands.push({ start: bandStart, end: Math.min(bandEnd, maxYear), label: `${bandStart}–${Math.min(bandEnd, maxYear)}`, analyses: subset });
    }
    return bands;
  }

  function correspondingDaySeries(analyses = []) {
    const aligned = A.alignedDailyRows(analyses);
    return {
      labels: aligned.map((entry) => entry.label.title),
      values: aligned.map((entry) => {
        const values = (entry.days || []).filter(Boolean).map((day) => Number(day.dollarsPerHour)).filter(Number.isFinite);
        return values.length ? medianNumber(values) : null;
      }),
      tooltips: aligned.map((entry) => {
        const contributing = (entry.days || []).map((day, index) => day ? { day, analysis: analyses[index] } : null).filter(Boolean);
        const values = contributing.map(({ day }) => Number(day.dollarsPerHour)).filter(Number.isFinite);
        if (!values.length) return null;
        const rows = contributing.flatMap(({ day, analysis }) => (analysis?.placementRows || []).filter((row) => A.text(row.dateKey) === A.text(day.dateKey)));
        return {
          title: `Corresponding ${entry.label.title}`,
          detail: `${contributing.length} fundraiser observation${contributing.length === 1 ? '' : 's'} · median ${money(medianNumber(values))}/hr`,
          lines: programTooltipLinesForRows(rows)
        };
      })
    };
  }

  function historicalCorrespondingDayViewData(analyses = [], view = 'groups') {
    const combined = correspondingDaySeries(analyses);
    const labels = combined.labels;
    const ordered = chronologicalAnalyses(analyses);
    const groups = view === 'years'
      ? [...new Set(ordered.map(historyYearForAnalysis).filter(Number.isFinite))].sort((a, b) => a - b).map((year) => ({
          label: String(year),
          analyses: ordered.filter((analysis) => historyYearForAnalysis(analysis) === year)
        }))
      : yearHistoryBands(ordered, 3);
    const series = groups.map((group, groupIndex) => {
      const data = correspondingDaySeries(group.analyses);
      const byLabel = new Map(data.labels.map((label, index) => [label, { value: data.values[index], tooltip: data.tooltips?.[index] || null }]));
      const baseStyle = CHART_STYLES[groupIndex % CHART_STYLES.length];
      return {
        label: group.label,
        values: labels.map((label) => byLabel.has(label) ? byLabel.get(label).value : null),
        tooltips: labels.map((label) => byLabel.has(label) ? byLabel.get(label).tooltip : null),
        style: { ...baseStyle, width: view === 'years' ? 1.15 : 1.5 }
      };
    });
    series.push({
      label: 'All selected years',
      values: combined.values,
      tooltips: combined.tooltips,
      style: { stroke: '#ff2020', dash: '', width: 2.8 }
    });
    const trend = linearTrend(combined.values);
    if (trend.n >= 2) {
      const sign = trend.slope >= 0 ? '+' : '−';
      const slope = money(Math.abs(trend.slope));
      series.push({
        label: `Long-term linear trend: ${sign}${slope}/hr per fundraiser-day position · R² ${trend.r2.toFixed(2)}`,
        values: trend.values,
        style: { stroke: '#ff2020', dash: '9 4', width: 1.4 }
      });
    }
    return { labels, series };
  }

  function historicalCorrespondingDaysCard(analyses = []) {
    const view = state.historicalCorrespondingView === 'years' ? 'years' : 'groups';
    const data = historicalCorrespondingDayViewData(analyses, view);
    const description = view === 'years'
      ? 'Each year is shown separately so annual changes in fundraiser-day productivity stay visible. The bright red solid line combines all selected years; the dashed red least-squares trend line reports the long-term slope across fundraiser-day positions with R² in the legend.'
      : 'Three-year groups reduce single-year noise while preserving more change than the former five-year bands. The bright red solid line combines all selected years; the dashed red least-squares trend line reports the long-term slope across fundraiser-day positions with R² in the legend.';
    const toggle = `<div class="chart-view-toggle" role="group" aria-label="Corresponding fundraiser day view"><button type="button" class="report-button ${view === 'groups' ? 'active' : ''}" data-corresponding-view="groups" aria-pressed="${view === 'groups' ? 'true' : 'false'}">3-Year Groups</button><button type="button" class="report-button ${view === 'years' ? 'active' : ''}" data-corresponding-view="years" aria-pressed="${view === 'years' ? 'true' : 'false'}">All Years</button></div>`;
    const chart = lineChartSvg({
      labels: data.labels,
      series: data.series,
      ariaLabel: `Historical corresponding fundraiser day performance by ${view === 'years' ? 'year' : 'three-year period'}`,
      className: 'historical-corresponding-days',
      legendTop: true,
      verticalGridEvery: 1,
      ...rateChartOptions()
    });
    return `<section class="visual-card visual-card-wide historical-corresponding-days-card"><div class="section-heading"><div><h3>Corresponding fundraiser days by era</h3><p>${escapeHtml(description)}</p></div></div>${toggle}${chart}</section>`;
  }

  function bindHistoricalChartControls(root = $('#report-output')) {
    if (!root) return;
    root.querySelectorAll('[data-corresponding-view]').forEach((button) => button.addEventListener('click', () => {
      const next = button.getAttribute('data-corresponding-view') === 'years' ? 'years' : 'groups';
      if (state.historicalCorrespondingView === next) return;
      state.historicalCorrespondingView = next;
      void renderHistoricalReport();
    }));
  }

  function currentCorrespondingDayComparisonData(analysis, historical = []) {
    const baseline = historical.filter((item) => A.text(item.schedule?.id || '') !== A.text(analysis.schedule?.id || ''));
    const combined = A.alignedDailyRows([analysis, ...baseline]);
    return {
      labels: combined.map((entry) => entry.label.title),
      current: combined.map((entry) => entry.days?.[0] ? Number(entry.days[0].dollarsPerHour) : null),
      currentTooltips: combined.map((entry) => {
        const day = entry.days?.[0] || null;
        if (!day) return null;
        return {
          title: `${analysis.schedule.title} · ${entry.label.title}`,
          detail: `${formatDate(day.date)} · ${money(day.dollarsPerHour)}/hr`,
          lines: programResultsForFundraiserDay(analysis, day).map((item) => item.known ? `${item.title} — ${money(item.dollars)}` : `${item.title} — result unavailable`)
        };
      }),
      historical: combined.map((entry) => {
        const values = (entry.days || []).slice(1).filter(Boolean).map((day) => Number(day.dollarsPerHour)).filter(Number.isFinite);
        return values.length ? medianNumber(values) : null;
      }),
      historicalTooltips: combined.map((entry) => {
        const pairs = (entry.days || []).slice(1).map((day, index) => day ? { day, analysis: baseline[index] } : null).filter(Boolean);
        const values = pairs.map(({ day }) => Number(day.dollarsPerHour)).filter(Number.isFinite);
        if (!values.length) return null;
        const rows = pairs.flatMap(({ day, analysis: item }) => (item?.placementRows || []).filter((row) => A.text(row.dateKey) === A.text(day.dateKey)));
        return {
          title: `Historical median · ${entry.label.title}`,
          detail: `${pairs.length} fundraiser observation${pairs.length === 1 ? '' : 's'} · ${money(medianNumber(values))}/hr`,
          lines: programTooltipLinesForRows(rows)
        };
      })
    };
  }

  function chartCard(title, description, chart, className = '') {
    return `<section class="visual-card ${escapeHtml(className)}"><div class="section-heading"><div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p></div></div>${chart}</section>`;
  }

  function rateChartOptions(yLabel = 'Broadcast $ / pledge hour') {
    return {
      yLabel,
      axisFormatter: (value) => money(value),
      pointFormatter: (value) => `${money(value)}/hr`
    };
  }

  function trendSeriesForHistory(analyses, metric) {
    const ordered = chronologicalAnalyses(analyses);
    return {
      ordered,
      labels: ordered.map(analysisTrendLabel),
      axisLabels: ordered.map(compactTrendAxisLabel),
      values: ordered.map((analysis) => Number(metric(analysis) || 0)),
      dates: ordered.map((analysis) => A.text(analysis.schedule?.startDate || analysis.schedule?.endDate || '')),
      tooltips: ordered.map((analysis) => analysisProgramTooltip(
        analysis,
        analysis.schedule.title,
        `${formatDate(analysis.schedule.startDate)}–${formatDate(analysis.schedule.endDate)} · ${money(analysis.broadcastDollars)} Broadcast · ${count(analysis.pledges)} pledges`
      ))
    };
  }

  function historicalSeasonTrendData(analyses = []) {
    const ordered = chronologicalAnalyses(analyses);
    const years = [...new Set(ordered.map((analysis) => Number(analysis.schedule?.year || 0)).filter(Boolean))].sort((a, b) => a - b);
    const seasons = HISTORICAL_SEASONS.filter((season) => ordered.some((analysis) => historicalSeasonBucket(analysis) === season));
    return {
      labels: years.map(String),
      dates: years.map((year) => `${year}-01-01`),
      series: seasons.map((season) => ({
        label: season,
        values: years.map((year) => {
          const values = ordered.filter((analysis) => Number(analysis.schedule?.year || 0) === year && historicalSeasonBucket(analysis) === season).map(rateForAnalysis).filter((value) => Number.isFinite(Number(value)));
          return values.length ? medianNumber(values) : null;
        }),
        tooltips: years.map((year) => {
          const subset = ordered.filter((analysis) => Number(analysis.schedule?.year || 0) === year && historicalSeasonBucket(analysis) === season);
          if (!subset.length) return null;
          return aggregateProgramTooltip(subset, `${season} ${year}`, `${subset.length} fundraiser${subset.length === 1 ? '' : 's'} contributing to this point`);
        })
      }))
    };
  }

  function historicalCorrespondingDayData(analyses = []) {
    return correspondingDaySeries(analyses);
  }

  function rankingRows(analyses, dimension, options = {}) {
    return A.historicalRanking(analyses, dimension, options);
  }

  function rankingBarCard(analyses, dimension, title, description, options = {}, limit = 10) {
    const rows = rankingRows(analyses, dimension, options).slice(0, limit);
    return chartCard(title, description, barChartSvg({
      labels: rows.map((row) => historicalKeyLabel(dimension, row.key)),
      series: [{
        label: 'Historical median',
        values: rows.map((row) => Number(row.medianDollarsPerHour || 0)),
        tooltips: rows.map((row) => historicalRankingTooltip(analyses, dimension, row))
      }],
      ariaLabel: `${title} historical median rate`,
      className: `historical-${dimension}-overview`,
      ...rateChartOptions()
    }));
  }

  function historicalStartTimeOverviewCard(analyses = []) {
    const sets = [
      ['Weekday', analysesForWeekpart(analyses, 'Weekday')],
      ['Saturday', analysesForWeekpart(analyses, 'Saturday')],
      ['Sunday', analysesForWeekpart(analyses, 'Sunday')]
    ].map(([label, subset]) => [label, subset, rankingRows(subset, 'startTime')]);
    const keys = [...new Set(sets.flatMap(([_label, _subset, rows]) => rows.map((row) => Number(row.key)).filter(Number.isFinite)))].sort((a, b) => a - b);
    return chartCard(
      'Start-time performance',
      'Historical fundraiser-balanced median $/hour by schedule-reconciled 30-minute start slot. The detailed tables below retain the evidence counts and thresholds.',
      barChartSvg({
        labels: keys.map(formatTime),
        series: sets.map(([label, subset, rows]) => {
          const byKey = new Map(rows.map((row) => [Number(row.key), Number(row.medianDollarsPerHour || 0)]));
          return {
            label,
            values: keys.map((key) => byKey.has(key) ? byKey.get(key) : null),
            tooltips: keys.map((key) => byKey.has(key)
              ? aggregateProgramTooltip(
                  subset,
                  `${label} · ${formatTime(key)}`,
                  `${money(byKey.get(key))}/hr historical fundraiser-balanced median`,
                  (row) => startBucketForRow(row) === key
                )
              : null)
          };
        }),
        ariaLabel: 'Historical start-time performance by weekday, Saturday, and Sunday',
        className: 'historical-start-time-overview',
        ...rateChartOptions()
      })
    );
  }

  function historicalVisualOverview(analyses = []) {
    const productivity = trendSeriesForHistory(analyses, rateForAnalysis);
    const gifts = trendSeriesForHistory(analyses, (analysis) => A.dollarsPerPledge(analysis.broadcastDollars, analysis.pledges));
    const seasonal = historicalSeasonTrendData(analyses);
    const overview = [
      chartCard('Fundraiser productivity over time', 'One observation per fundraiser. Every fundraiser keeps its own tick and vertical guide; compact season labels keep the full chronology visible.', lineChartSvg({
        labels: productivity.labels,
        xDisplayLabels: productivity.axisLabels,
        series: [{ label: 'Broadcast $ / pledge hour', values: productivity.values, tooltips: productivity.tooltips }],
        ariaLabel: 'Historical fundraiser productivity over time',
        className: 'historical-productivity-trend',
        xLabelEvery: 1,
        verticalGridEvery: 1,
        xDateValues: productivity.dates,
        eventAnnotations: historicalEventAnnotationsForDates(productivity.dates),
        ...rateChartOptions()
      }), 'visual-card-wide'),
      chartCard('Average gift over time', 'Broadcast dollars per pledge by fundraiser, separating changes in gift size from changes in donor frequency. Compact labels preserve every fundraiser on the time axis.', lineChartSvg({
        labels: gifts.labels,
        xDisplayLabels: gifts.axisLabels,
        series: [{ label: '$ / pledge', values: gifts.values, tooltips: gifts.tooltips }],
        ariaLabel: 'Historical dollars per pledge over time',
        className: 'historical-gift-trend',
        yLabel: 'Broadcast $ / pledge',
        axisFormatter: (value) => money(value),
        pointFormatter: (value) => money(value),
        xLabelEvery: 1,
        verticalGridEvery: 1,
        xDateValues: gifts.dates,
        eventAnnotations: historicalEventAnnotationsForDates(gifts.dates)
      }), 'visual-card-wide'),
      chartCard('Season performance over time', 'March, June, August, December, and Special fundraising periods are shown across years rather than collapsed into one lifetime season ranking.', lineChartSvg({
        labels: seasonal.labels,
        series: seasonal.series,
        ariaLabel: 'Historical fundraiser season performance over time',
        className: 'historical-season-trend',
        legendTop: true,
        verticalGridEvery: 1,
        xDateValues: seasonal.dates,
        eventAnnotations: historicalEventAnnotationsForDates(seasonal.dates),
        ...rateChartOptions()
      }), 'visual-card-wide'),
      historicalCorrespondingDaysCard(analyses),
      rankingBarCard(analyses, 'topic', 'Topic performance', 'Top historical topics by fundraiser-balanced median $/hour. Full evidence counts appear in the table below.'),
      rankingBarCard(analyses, 'subtopic', 'Subtopic performance', 'Top historical subtopics by fundraiser-balanced median $/hour. Full evidence counts appear in the table below.', {}, 10),
      historicalStartTimeOverviewCard(analyses),
      rankingBarCard(analyses, 'daypart', 'Daypart performance', 'Historical median performance by morning, afternoon, early evening, prime, and overnight.'),
      rankingBarCard(analyses, 'weekpart', 'Weekday / Saturday / Sunday', 'Historical median performance by day type.'),
      rankingBarCard(analyses, 'breakType', 'Live vs pre-recorded breaks', 'Historical median performance using saved schedule live-break flags. Live evidence is shown even when only one fundraiser currently retains the flag.', { minAirings: 1, minFundraisers: 1, minTitles: 1 }),
      rankingBarCard(analyses, 'distributor', 'Distributor performance', 'Top distributors by historical fundraiser-balanced median $/hour.', {}, 10)
    ];
    return `<section class="sheet-section visual-overview historical-visual-overview"><div class="section-heading"><div><h2>Historical patterns at a glance</h2><p>Graphs come first for quick reading. The detailed evidence tables below use the same fundraiser-balanced methodology and provide the sample sizes behind each picture.</p></div></div><div class="visual-grid">${overview.join('')}</div></section>`;
  }

  function currentTopicComparisonData(analysis, historical) {
    const current = A.topicComparisonRows([analysis])
      .map((row) => ({ key: row.key, value: row.values[0] }))
      .filter((item) => Number(item.value?.scheduled || 0) > 0 && Number(item.value?.rateMinutes || 0) > 0)
      .sort((a, b) => Number(b.value.dollarsPerHour || 0) - Number(a.value.dollarsPerHour || 0))
      .slice(0, 10);
    const historicalRows = rankingRows(historical, 'topic');
    const historicalByKey = new Map(historicalRows.map((row) => [A.lookupKey(row.key), row]));
    return {
      labels: current.map((item) => item.key),
      current: current.map((item) => Number(item.value.dollarsPerHour || 0)),
      currentTooltips: current.map((item) => aggregateProgramTooltip(
        [analysis],
        `${analysis.schedule.title} · ${item.key}`,
        `${money(item.value.dollarsPerHour)}/hr · ${money(item.value.dollars)} Broadcast · ${count(item.value.pledges)} pledges`,
        (row) => A.lookupKey(row.topic) === A.lookupKey(item.key)
      )),
      historical: current.map((item) => historicalByKey.has(A.lookupKey(item.key)) ? Number(historicalByKey.get(A.lookupKey(item.key)).medianDollarsPerHour || 0) : null),
      historicalTooltips: current.map((item) => {
        const row = historicalByKey.get(A.lookupKey(item.key));
        return row ? historicalRankingTooltip(historical, 'topic', row) : null;
      })
    };
  }

  function currentProgramRateData(analysis) {
    const rows = A.programResultsRows(analysis)
      .filter((row) => !isNonSpecificLabel(row.title) && Number(row.rateMinutes || 0) > 0)
      .sort((a, b) => Number(b.dollarsPerHour || 0) - Number(a.dollarsPerHour || 0))
      .slice(0, 10);
    return {
      labels: rows.map((row) => row.title),
      values: rows.map((row) => Number(row.dollarsPerHour || 0)),
      tooltips: rows.map((row) => aggregateProgramTooltip(
        [analysis],
        row.title,
        `${money(row.dollarsPerHour)}/hr · ${money(row.dollars)} Broadcast · ${count(row.pledges)} pledges · ${count(row.airings)} airing${Number(row.airings) === 1 ? '' : 's'}`,
        (placement) => A.lookupKey(placement.title || placement.plannedTitle || '') === A.lookupKey(row.title)
      ))
    };
  }

  function selectedHistoryTrendCard(analysis, historical, metric, title, description, yLabel, suffix = '/hr') {
    const trend = trendSeriesForHistory(historical, metric);
    const selectedId = A.text(analysis.schedule?.id || '');
    const marker = trend.ordered.map((item, index) => A.text(item.schedule?.id || '') === selectedId ? trend.values[index] : null);
    return chartCard(title, description, lineChartSvg({
      labels: trend.labels,
      series: [
        { label: 'Historical', values: trend.values, tooltips: trend.tooltips },
        { label: 'Selected fundraiser', values: marker, tooltips: trend.tooltips.map((tooltip, index) => marker[index] === null ? null : tooltip) }
      ],
      ariaLabel: title,
      className: 'fundraiser-history-trend',
      legendTop: true,
      yLabel,
      axisFormatter: (value) => money(value),
      pointFormatter: (value) => suffix ? `${money(value)}${suffix}` : money(value),
      xDateValues: trend.dates,
      eventAnnotations: historicalEventAnnotationsForDates(trend.dates)
    }));
  }

  function fundraiserVisualOverview(analysis, historical = []) {
    const days = A.calendarDays(analysis);
    const corresponding = currentCorrespondingDayComparisonData(analysis, historical);
    const topics = currentTopicComparisonData(analysis, historical);
    const programs = currentProgramRateData(analysis);
    const cards = [
      chartCard('Daily Broadcast income', 'Daily Broadcast dollars. The day-by-day table later in the report supplies hours, $/hour, pledges, and weather.', incomeBarChartSvg(days, analysis)),
      chartCard('Corresponding fundraiser days vs history', 'The selected fundraiser is aligned to the same fundraiser-day positions used in Historical Analytics, preserving actual calendar behavior around the first Saturday.', lineChartSvg({
        labels: corresponding.labels,
        series: [
          { label: 'This fundraiser', values: corresponding.current, tooltips: corresponding.currentTooltips },
          { label: 'Historical median', values: corresponding.historical, tooltips: corresponding.historicalTooltips }
        ],
        ariaLabel: 'Current corresponding fundraiser days compared with historical median',
        className: 'fundraiser-corresponding-days-comparison',
        legendTop: true,
        verticalGridEvery: 1,
        ...rateChartOptions()
      })),
      selectedHistoryTrendCard(analysis, historical, rateForAnalysis, 'Productivity in historical context', 'Broadcast $/pledge-hour across the complete fundraiser history, with the selected fundraiser marked.', 'Broadcast $ / pledge hour'),
      selectedHistoryTrendCard(analysis, historical, (item) => A.dollarsPerPledge(item.broadcastDollars, item.pledges), 'Average gift in historical context', 'Broadcast dollars per pledge across fundraiser history, with the selected fundraiser marked.', 'Broadcast $ / pledge', ''),
      chartCard('Topic performance vs history', 'Current topic $/hour beside the historical fundraiser-level median for the same topic when enough historical evidence exists.', barChartSvg({
        labels: topics.labels,
        series: [
          { label: 'This fundraiser', values: topics.current, tooltips: topics.currentTooltips },
          { label: 'Historical median', values: topics.historical, tooltips: topics.historicalTooltips }
        ],
        ariaLabel: 'Current topic performance compared with historical medians',
        className: 'fundraiser-topic-comparison',
        ...rateChartOptions()
      })),
      chartCard('Top program rates', 'The strongest rate-valid programs in this fundraiser. The program-results table later supplies dollars, pledges, length, and airing counts.', barChartSvg({
        labels: programs.labels,
        series: [{ label: 'This fundraiser', values: programs.values, tooltips: programs.tooltips }],
        ariaLabel: 'Top current fundraiser program rates',
        className: 'fundraiser-program-overview',
        ...rateChartOptions()
      }))
    ];
    return `<section class="sheet-section visual-overview fundraiser-visual-overview"><div class="section-heading"><div><h2>Fundraiser at a glance</h2><p>Graphs lead the report for quick review. The tables that follow provide the detailed records and evidence behind each pattern.</p></div></div><div class="visual-grid">${cards.join('')}</div></section>`;
  }

  function comparisonPhrase(current, baseline, noun = 'historical median') {
    if (!(Number.isFinite(Number(current)) && Number.isFinite(Number(baseline))) || Number(baseline) === 0) return `No stable ${noun} is available for comparison.`;
    const difference = ((Number(current) - Number(baseline)) / Math.abs(Number(baseline))) * 100;
    if (Math.abs(difference) < 2) return `essentially even with the ${noun}`;
    return `${Math.abs(Math.round(difference))}% ${difference > 0 ? 'above' : 'below'} the ${noun}`;
  }

  function historicalContextParagraphs(analysis, historical = []) {
    const historyWithoutCurrent = historical.filter((item) => A.text(item.schedule?.id || '') !== A.text(analysis.schedule?.id || ''));
    const baseline = historyWithoutCurrent.length ? historyWithoutCurrent : historical;
    const overallRates = baseline.map(rateForAnalysis).filter((value) => Number.isFinite(Number(value)));
    const currentRate = rateForAnalysis(analysis);
    const overallMedian = medianNumber(overallRates);
    const percentile = percentileForValue(overallRates, currentRate);
    const sameSeason = baseline.filter((item) => item.schedule?.season && item.schedule.season === analysis.schedule?.season);
    const seasonMedian = medianNumber(sameSeason.map(rateForAnalysis).filter((value) => Number.isFinite(Number(value))));
    const currentGift = A.dollarsPerPledge(analysis.broadcastDollars, analysis.pledges);
    const giftMedian = medianNumber(baseline.map((item) => A.dollarsPerPledge(item.broadcastDollars, item.pledges)).filter((value) => Number.isFinite(Number(value))));
    const currentPledgesPerHour = pledgeRateForAnalysis(analysis);
    const pledgeRateMedian = medianNumber(baseline.map(pledgeRateForAnalysis).filter((value) => Number.isFinite(Number(value))));
    const corresponding = currentCorrespondingDayComparisonData(analysis, baseline);
    const comparableDays = corresponding.labels.map((label, index) => ({ label, current: corresponding.current[index], historical: corresponding.historical[index] }))
      .filter((row) => Number.isFinite(Number(row.current)) && Number.isFinite(Number(row.historical)));
    const strongestDay = [...comparableDays].sort((a, b) => Number(b.current || 0) - Number(a.current || 0))[0] || null;
    const topicRows = currentTopicComparisonData(analysis, baseline);
    let topicText = 'There is not enough rate-valid topic data for a historical comparison.';
    if (topicRows.labels.length) {
      const bestIndex = topicRows.current.reduce((best, value, index, values) => Number(value || 0) > Number(values[best] || 0) ? index : best, 0);
      const topic = topicRows.labels[bestIndex];
      const historicalTopic = topicRows.historical[bestIndex];
      topicText = `${topic} was the strongest rate-valid topic in this fundraiser at ${money(topicRows.current[bestIndex])}/hr. ${historicalTopic !== null && historicalTopic !== undefined && Number.isFinite(Number(historicalTopic)) ? `That is ${comparisonPhrase(topicRows.current[bestIndex], historicalTopic, `${topic} historical median`)}.` : 'That topic does not yet have enough historical evidence for a stable median.'}`;
    }
    const daypartCurrent = rankingRows([analysis], 'daypart', { minAirings: 1, minFundraisers: 1, minTitles: 1 });
    const daypartHistory = rankingRows(baseline, 'daypart');
    let timingText = 'There is not enough rate-valid daypart evidence to compare this fundraiser with history.';
    if (daypartCurrent.length) {
      const best = daypartCurrent[0];
      const historic = daypartHistory.find((row) => A.lookupKey(row.key) === A.lookupKey(best.key));
      timingText = `${historicalKeyLabel('daypart', best.key)} was this fundraiser’s strongest daypart at ${money(best.medianDollarsPerHour)}/hr. ${historic ? `That is ${comparisonPhrase(best.medianDollarsPerHour, historic.medianDollarsPerHour, `${historicalKeyLabel('daypart', best.key)} historical median`)}.` : 'The historical evidence threshold is not met for that same daypart.'}`;
    }
    return [
      {
        title: 'Overall productivity',
        text: `${analysis.schedule.title} produced ${money(currentRate)}/pledge hour, ${comparisonPhrase(currentRate, overallMedian)}${percentile == null ? '' : ` and roughly the ${percentile}th percentile of the comparison history`}.${sameSeason.length && seasonMedian > 0 ? ` Against prior ${analysis.schedule.season} fundraisers, it is ${comparisonPhrase(currentRate, seasonMedian, `${analysis.schedule.season} median`)}.` : ''}`
      },
      {
        title: 'Donor behavior',
        text: `Average Broadcast gift was ${money(currentGift)}, ${comparisonPhrase(currentGift, giftMedian, 'historical $/pledge median')}. Pledges arrived at ${count(currentPledgesPerHour, 2)} per pledge hour, ${comparisonPhrase(currentPledgesPerHour, pledgeRateMedian, 'historical pledges/hour median')}. This helps distinguish stronger donor volume from larger gifts.`
      },
      {
        title: 'Fundraiser-day pattern',
        text: strongestDay
          ? `${strongestDay.label} was the strongest directly comparable fundraiser-day position at ${money(strongestDay.current)}/hr, ${comparisonPhrase(strongestDay.current, strongestDay.historical, `${strongestDay.label} historical median`)}. The comparison preserves actual fundraiser-day placement rather than normalizing the drive into arbitrary fifths.`
          : 'Corresponding-day comparison is unavailable because there are not enough directly aligned day-level rate observations.'
      },
      { title: 'Programming mix', text: topicText },
      { title: 'Scheduling pattern', text: timingText }
    ];
  }

  function fundraiserHistoricalContext(analysis, historical = []) {
    const paragraphs = historicalContextParagraphs(analysis, historical);
    return `<section class="sheet-section historical-context"><div class="section-heading"><div><h2>Historical context</h2><p>The selected fundraiser is interpreted against prior fundraiser-level evidence so the report answers not only what happened, but whether it was unusual.</p></div></div><div class="historical-context-grid">${paragraphs.map((item) => `<article><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.text)}</p></article>`).join('')}</div></section>`;
  }

  function historicalReportBody(analyses) {
    return [
      historicalVisualOverview(analyses),
      historicalSeasonTable(analyses),
      historicalRankingTable(analyses, 'topic', 'Topic performance', 'Each fundraiser contributes one topic-specific $/pledge-hour observation; topics require at least 3 rate-valid airings across at least 2 fundraisers.'),
      historicalRankingTable(analyses, 'subtopic', 'Subtopic performance', 'Each fundraiser contributes one subtopic-specific $/pledge-hour observation; subtopics require at least 3 rate-valid airings across at least 2 fundraisers.'),
      historicalStartTimeTables(analyses),
      historicalRankingTable(analyses, 'weekpart', 'Weekday / Saturday / Sunday', 'Each fundraiser contributes one aggregated weekday, Saturday, or Sunday $/pledge-hour observation.'),
      historicalRankingTable(analyses, 'daypart', 'Daypart performance', 'Each fundraiser contributes one $/pledge-hour observation for each daypart it used: morning, afternoon, early evening, prime, or overnight.'),
      historicalRankingTable(analyses, 'breakType', 'Live break vs pre-recorded break', 'Each fundraiser contributes one rate per break type. Uses saved schedule live-break flags only; unmatched imported rows are excluded. Live evidence is shown when at least one rate-valid live airing survives in saved schedule history.', { minAirings: 1, minFundraisers: 1, minTitles: 1 }),
      historicalRankingTable(analyses, 'distributor', 'Distributor performance', 'Each fundraiser contributes one distributor-specific $/pledge-hour observation; distributors require at least 3 rate-valid airings across at least 2 fundraisers.')
    ].join('');
  }

  async function renderHistoricalReport() {
    const analyses = historicalAnalyses();
    if (!analyses.length) {
      $('#report-output').innerHTML = '<div class="report-empty">No fundraiser history is available.</div>';
      return;
    }
    if (!(await ensureDurationDecision(analyses))) return;
    $('#report-output').innerHTML = `<article class="one-sheet historical-sheet">${historicalHeader(analyses)}${durationNoticeSection(analyses)}${historicalReportBody(analyses)}<footer class="sheet-footer">Historical rankings use fundraiser-balanced median Broadcast $/hour: each fundraiser contributes at most one rate observation to each category or start-time slot, regardless of how many individual programs it aired there. A category is omitted for a fundraiser if any of its scheduled rows in that category has an unknown result or missing duration. Non-Specific Pledges are not treated as incomplete program/topic data. Start-time rankings are evaluated separately for Weekdays, Saturdays, and Sundays; each requires 5 rate-valid airings across 3 rate-valid fundraisers and 3 distinct rate-valid titles. Imported results that cannot be reconciled to a saved schedule placement remain in fundraiser totals but are excluded from historical performance rankings.</footer></article>`;
    bindChartTooltips($('#report-output'));
    bindHistoricalChartControls($('#report-output'));
  }

  async function initHistorical() {
    document.title = 'WNMU Historical Fundraiser Analytics';
    $('#report-page-title').textContent = 'Historical Fundraiser Analytics';
    $('#report-page-subtitle').textContent = 'Retrospective patterns across the full pledge record';
    historicalControls();
    await renderHistoricalReport();
  }

  function preflightResolveLibraryRow(row = {}) {
    const id = A.text(row?.pledge_program_id || row?.manual_match_program_id || row?.program_id || '');
    if (id && state.indexes?.byId?.has(id)) return state.indexes.byId.get(id);
    const nola = A.text(row?.nola_code || row?.nola || row?.program_nola || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (nola) {
      const candidates = state.indexes?.byNola?.get(nola) || [];
      if (candidates.length === 1) return candidates[0];
    }
    const title = A.lookupKey(row?.matched_library_title || row?.program_title || row?.title || row?.imported_program_title || '');
    return title ? state.indexes?.byTitle?.get(title) || null : null;
  }

  function preflightRepairRows(startDate = '', endDate = '') {
    const start = A.text(startDate);
    const end = A.text(endDate || startDate);
    if (!(start && end)) return [];
    return (state.airings || []).filter((row) => {
      const date = A.importedDateKey?.(row) || A.text(row?.air_date || '').slice(0, 10);
      return date && date >= start && date <= end;
    });
  }

  function preflightRepairPlacementCandidate(row = {}, index = 0) {
    const sourceTitle = A.text(row?.imported_program_title || row?.program_title || row?.title || '');
    if (isNonSpecificLabel(sourceTitle) || isNonSpecificLabel(row?.matched_library_title || '')) return { row, skipReason: 'non-specific' };
    const libraryRow = preflightResolveLibraryRow(row);
    if (!libraryRow) return { row, skipReason: 'no-library-match' };
    const programId = A.text(libraryRow?.id || row?.program_id || row?.pledge_program_id || '');
    if (!programId) return { row, skipReason: 'no-library-match' };
    const dateKey = A.importedDateKey?.(row) || A.text(row?.air_date || '').slice(0, 10);
    const startMinutes = A.importedStartMinutes?.(row);
    if (!dateKey || !Number.isFinite(Number(startMinutes))) return { row, skipReason: 'bad-date-time' };
    const directRuntime = Number(row?.program_minutes ?? row?.runtime_minutes ?? row?.length_minutes ?? 0) || 0;
    const lengthMinutes = Number(A.libraryRuntimeMinutes?.(libraryRow) || directRuntime || 0);
    if (!(lengthMinutes > 0)) return { row, skipReason: 'missing-duration' };
    const programTitle = A.text(libraryRow?.title || A.importedTitle?.(row) || sourceTitle || 'Untitled program');
    const sourceHash = A.text(row?.row_hash || row?.id || '');
    return {
      row,
      slotKey: `${dateKey}|${Number(startMinutes)}`,
      placement: {
        id: `preflight-${sourceHash || `${dateKey}-${startMinutes}-${programId}-${index}`}`,
        programId,
        programTitle,
        dateKey,
        startMinutes: Number(startMinutes),
        endMinutes: Number(startMinutes) + lengthMinutes,
        lengthMinutes,
        importedFromReport: true,
        sourceAiringHash: sourceHash,
        sourceName: A.text(row?.source_file_name || ''),
        importedBroadcastDollars: Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0,
        importedPledges: Number(row?.pledge_count || row?.pledges || 0) || 0,
        nolaCode: A.text(libraryRow?.nola_code || row?.nola_code || '')
      }
    };
  }

  function preflightRepairTitle(startDate = '', endDate = '') {
    const parsed = A.parseDate(startDate);
    const season = A.seasonForDate(parsed) || 'Fundraiser';
    const year = parsed?.getFullYear() || '';
    const base = `${season}${year ? ` ${year}` : ''}`.trim();
    const duplicateTitle = state.schedules.some((schedule) => A.lookupKey(schedule?.title || '') === A.lookupKey(base));
    return duplicateTitle ? `${base} Fundraiser · ${formatDate(startDate, false)}–${formatDate(endDate || startDate, false)}` : base;
  }

  function buildPreflightScheduleRepairPreview(startDate = '', endDate = '') {
    const start = A.text(startDate);
    const end = A.text(endDate || startDate);
    const rows = preflightRepairRows(start, end);
    const candidates = rows.map(preflightRepairPlacementCandidate);
    const slotGroups = new Map();
    candidates.filter((item) => item.placement).forEach((item) => {
      if (!slotGroups.has(item.slotKey)) slotGroups.set(item.slotKey, []);
      slotGroups.get(item.slotKey).push(item);
    });
    const collisionKeys = new Set([...slotGroups.entries()].filter(([_key, items]) => items.length > 1).map(([key]) => key));
    const placements = candidates
      .filter((item) => item.placement && !collisionKeys.has(item.slotKey))
      .map((item) => item.placement)
      .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.startMinutes - b.startMinutes || a.programTitle.localeCompare(b.programTitle));
    const skipped = candidates.filter((item) => !item.placement).length;
    const collisions = collisionKeys.size;
    const dollars = rows.reduce((sum, row) => sum + (Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0), 0);
    const pledges = rows.reduce((sum, row) => sum + (Number(row?.pledge_count || row?.pledges || 0) || 0), 0);
    return { startDate: start, endDate: end, title: preflightRepairTitle(start, end), rows, placements, skipped, collisions, dollars, pledges };
  }

  function closePreflightScheduleRepair() {
    document.getElementById('preflight-schedule-repair-modal')?.remove();
  }

  function preflightScheduleOverlap(startDate = '', endDate = '') {
    return state.schedules.find((schedule) => {
      const start = A.text(schedule?.startDate || '');
      const end = A.text(schedule?.endDate || start || '');
      return start && end && start <= endDate && end >= startDate;
    }) || null;
  }

  async function executePreflightScheduleRepair(preview, title = '') {
    if (!preview?.startDate || !preview?.endDate || !preview?.placements?.length) return;
    const overlap = preflightScheduleOverlap(preview.startDate, preview.endDate);
    if (overlap) {
      setStatus(`Repair stopped: ${overlap.title || 'a saved fundraiser'} overlaps ${preview.startDate}–${preview.endDate}. Refresh Preflight or choose a non-overlapping range.`, 'warn');
      return;
    }
    const resolvedTitle = A.text(title || preview.title || 'Recovered fundraiser');
    const confirmed = window.confirm(`Create ${resolvedTitle} for ${preview.startDate}–${preview.endDate} with ${preview.placements.length} reconstructed program placement${preview.placements.length === 1 ? '' : 's'}?\n\nThis creates one new fundraiser schedule. It does not delete, merge, shorten, or overwrite any existing schedule.`);
    if (!confirmed) return;
    const now = new Date().toISOString();
    const randomPart = (globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)).replace(/[^a-z0-9-]/gi, '');
    const id = `schedule-${randomPart}`;
    const scheduleData = {
      id,
      title: resolvedTitle,
      startDate: preview.startDate,
      endDate: preview.endDate,
      dayStartHour: 7,
      dayEndHour: 25,
      dayStartMinutes: 420,
      dayEndMinutes: 1500,
      placements: preview.placements,
      onlineDollars: 0,
      mailDollars: 0,
      goalDollars: 0,
      meta: {
        autoCreatedFromReports: false,
        importedFromReports: true,
        repairedFromPreflight: true,
        repairCreatedAt: now,
        repairSourceRange: `${preview.startDate}|${preview.endDate}`,
        repairImportedRowCount: preview.rows.length,
        repairPlacementCount: preview.placements.length
      }
    };
    setStatus(`Creating recovered fundraiser ${preview.startDate}–${preview.endDate}…`);
    const { data: createdRows, error } = await state.client.from('pledge_fundraiser_schedules').insert({
      id,
      title: resolvedTitle,
      start_date: preview.startDate,
      end_date: preview.endDate,
      day_start_hour: 7,
      day_end_hour: 25,
      schedule_data: scheduleData,
      updated_at: now
    }).select('id,title,start_date,end_date');
    if (error) throw error;
    const created = Array.isArray(createdRows) ? createdRows[0] : null;
    if (!created || A.text(created.id) !== id || A.text(created.start_date) !== preview.startDate || A.text(created.end_date) !== preview.endDate) {
      throw new Error('Supabase did not confirm the newly created fundraiser schedule. Nothing will be treated as repaired until the saved row can be read back.');
    }
    closePreflightScheduleRepair();
    await loadData();
    if (!state.schedules.some((schedule) => schedule.id === id)) {
      throw new Error(`The fundraiser was saved as ${id}, but the report loader did not retain it. Refresh before attempting another repair.`);
    }
    renderPreflightReport();
    setStatus(`Recovered ${resolvedTitle}: ${preview.placements.length} imported placement${preview.placements.length === 1 ? '' : 's'} across ${preview.startDate}–${preview.endDate}. Existing schedules were untouched.`);
  }

  function previewPreflightScheduleRepair(startDate = '', endDate = '') {
    closePreflightScheduleRepair();
    const modal = document.createElement('div');
    modal.id = 'preflight-schedule-repair-modal';
    modal.className = 'report-modal-backdrop';
    modal.innerHTML = `<div class="report-modal" role="dialog" aria-modal="true" aria-labelledby="preflight-schedule-repair-title">
      <div class="report-kicker">Non-destructive schedule repair preview</div>
      <h2 id="preflight-schedule-repair-title">Recover a missing fundraiser calendar</h2>
      <p>The imported pledge report proves activity occurred, but it does not get to invent the fundraiser boundaries. Confirm the authoritative dates before creating anything.</p>
      <div class="report-control-row preflight-repair-range">
        <label class="report-field"><span>Start date</span><input type="date" id="preflight-repair-start" value="${escapeHtml(startDate)}"></label>
        <label class="report-field"><span>End date</span><input type="date" id="preflight-repair-end" value="${escapeHtml(endDate || startDate)}"></label>
        <label class="report-field report-field-grow"><span>Schedule title</span><input type="text" id="preflight-repair-title-input"></label>
      </div>
      <div id="preflight-repair-preview"></div>
      <div class="report-modal-actions">
        <button type="button" class="report-button primary" data-action="create">Create missing schedule</button>
        <button type="button" class="report-button" data-action="cancel">Cancel</button>
      </div>
    </div>`;
    document.body.appendChild(modal);
    const startInput = modal.querySelector('#preflight-repair-start');
    const endInput = modal.querySelector('#preflight-repair-end');
    const titleInput = modal.querySelector('#preflight-repair-title-input');
    const previewBox = modal.querySelector('#preflight-repair-preview');
    const createButton = modal.querySelector('[data-action="create"]');
    let currentPreview = null;
    let titleWasEdited = false;

    const refresh = () => {
      const start = A.text(startInput?.value || '');
      const end = A.text(endInput?.value || start);
      currentPreview = start && end && start <= end ? buildPreflightScheduleRepairPreview(start, end) : null;
      if (titleInput && !titleWasEdited) titleInput.value = currentPreview?.title || '';
      const overlap = currentPreview ? preflightScheduleOverlap(start, end) : null;
      const canCreate = Boolean(currentPreview?.placements?.length) && !currentPreview?.collisions && !overlap;
      if (createButton) createButton.disabled = !canCreate;
      if (!previewBox) return;
      if (!currentPreview) {
        previewBox.innerHTML = '<p class="report-modal-note">Choose a valid start and end date.</p>';
        return;
      }
      previewBox.innerHTML = `<div class="duration-warning-list">
        <div><strong>${escapeHtml(count(currentPreview.rows.length))} imported rows</strong><span>${escapeHtml(money(currentPreview.dollars))} Broadcast · ${escapeHtml(count(currentPreview.pledges))} pledges</span></div>
        <div><strong>${escapeHtml(count(currentPreview.placements.length))} reconstructable placements</strong><span>Program Library identity, air date/time, and usable duration are known.</span></div>
        ${currentPreview.skipped ? `<div><strong>${escapeHtml(count(currentPreview.skipped))} rows not placed automatically</strong><span>Non-Specific, unmatched, invalid date/time, or missing-duration rows stay in imported history for manual review.</span></div>` : ''}
        ${currentPreview.collisions ? `<div><strong>${escapeHtml(count(currentPreview.collisions))} ambiguous schedule slots</strong><span>More than one imported program occupies the same date/time. Automatic creation is blocked.</span></div>` : ''}
        ${overlap ? `<div><strong>Overlaps ${escapeHtml(overlap.title || 'saved fundraiser')}</strong><span>${escapeHtml(overlap.startDate || '')}–${escapeHtml(overlap.endDate || '')}. Creation is blocked so no existing schedule is altered.</span></div>` : ''}
      </div>
      <p class="report-modal-note">This repair is additive only. It creates a new historical fundraiser from imported evidence and leaves every existing fundraiser untouched. Imported results may not reconstruct programs that were absent from the pledge report.</p>`;
    };
    startInput?.addEventListener('change', refresh);
    endInput?.addEventListener('change', refresh);
    titleInput?.addEventListener('input', () => { titleWasEdited = true; });
    modal.querySelector('[data-action="cancel"]')?.addEventListener('click', closePreflightScheduleRepair);
    modal.addEventListener('click', (event) => { if (event.target === modal) closePreflightScheduleRepair(); });
    createButton?.addEventListener('click', () => {
      if (!currentPreview) return;
      void executePreflightScheduleRepair(currentPreview, titleInput?.value || '').catch((error) => {
        console.error(error);
        setStatus(`Schedule repair failed: ${error?.message || error}`, 'warn');
      });
    });
    refresh();
  }

  function ensurePreflightProgramEditor() {
    let backdrop = document.getElementById('preflight-program-editor-backdrop');
    if (backdrop) return backdrop;
    backdrop = document.createElement('div');
    backdrop.id = 'preflight-program-editor-backdrop';
    backdrop.className = 'preflight-program-editor-backdrop hidden';
    backdrop.innerHTML = `<section class="preflight-program-editor-modal" role="dialog" aria-modal="true" aria-labelledby="preflight-program-editor-title">
      <header class="preflight-program-editor-head">
        <div><div class="report-kicker">Pledge Program Library editor</div><h2 id="preflight-program-editor-title">Program details</h2></div>
        <button type="button" class="report-button" id="preflight-program-editor-close">Close & refresh Preflight</button>
      </header>
      <div class="preflight-program-editor-body"><iframe id="preflight-program-editor-frame" title="Pledge Program Library detail editor"></iframe></div>
    </section>`;
    document.body.append(backdrop);
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) void closePreflightProgramEditor();
    });
    backdrop.querySelector('#preflight-program-editor-close')?.addEventListener('click', () => { void closePreflightProgramEditor(); });
    return backdrop;
  }

  function openPreflightProgramEditor(programId, title = '') {
    const id = A.text(programId || '');
    if (!id) return;
    const backdrop = ensurePreflightProgramEditor();
    const frame = backdrop.querySelector('#preflight-program-editor-frame');
    const heading = backdrop.querySelector('#preflight-program-editor-title');
    if (heading) heading.textContent = title ? `Edit ${title}` : 'Edit program';
    if (frame) frame.src = `./?openProgram=${encodeURIComponent(id)}&detailOnly=1&from=preflight`;
    backdrop.classList.remove('hidden');
    document.body.classList.add('preflight-program-editor-open');
    backdrop.querySelector('#preflight-program-editor-close')?.focus();
  }

  async function closePreflightProgramEditor({ refresh = true } = {}) {
    const backdrop = document.getElementById('preflight-program-editor-backdrop');
    if (!backdrop || backdrop.classList.contains('hidden')) return;
    backdrop.classList.add('hidden');
    document.body.classList.remove('preflight-program-editor-open');
    const frame = backdrop.querySelector('#preflight-program-editor-frame');
    if (frame) frame.src = 'about:blank';
    if (refresh && reportMode() === 'preflight') {
      if ($('#report-status')) $('#report-status').textContent = 'Refreshing Preflight after program edit…';
      await loadData();
      renderPreflightReport();
      if ($('#report-status')) $('#report-status').textContent = 'Preflight refreshed.';
    }
  }

  // Review decisions live on the owning schedule, not in the imported financial records.
  let preflightReviewItems=new Map();
  function preflightReviewKey(item) { return JSON.stringify([item.review?.scheduleId,item.review?.rowHash]); }
  function closePreflightAiringReview() { document.getElementById('preflight-airing-review')?.remove(); }
  function preflightReviewSource(item) {
    const matches=state.airings.filter(row=>A.text(row.row_hash)===item.review?.rowHash);
    return matches.length===1?matches[0]:null;
  }
  function preflightReviewPlacement(item,source,schedule) {
    if(!source||!schedule||schedule.reportOnly||!item.programId) return null;
    const explicit=A.text(source.manual_match_program_id||source.program_id||source.pledge_program_id);
    if(!explicit||explicit!==item.programId||!state.indexes.byId.has(explicit)) return null;
    const candidate=preflightRepairPlacementCandidate(source);
    const p=candidate.placement;
    if(!p||!p.sourceAiringHash||p.dateKey<schedule.startDate||p.dateKey>schedule.endDate||p.startMinutes<0||p.startMinutes>=1440||p.startMinutes%30!==0) return null;
    const stamp=(date,m)=>Date.parse(date+'T00:00:00Z')+Number(m)*60000;
    const start=stamp(p.dateKey,p.startMinutes),end=start+Math.ceil(p.lengthMinutes/30)*30*60000;
    if(!Number.isFinite(start)||!Number.isFinite(end)) return null;
    const conflict=(schedule.placements||[]).some(x=>{
      if(A.text(x.sourceAiringHash)===p.sourceAiringHash)return true;
      const a=stamp(x.dateKey,Number(x.startMinutes)),length=Math.max(1,Number(x.lengthMinutes)||Number(x.endMinutes)-Number(x.startMinutes)||30),z=a+Math.ceil(length/30)*30*60000;
      return a<end&&z>start;
    });
    if(conflict)return null;
    return {...p,sourceImportBatchId:A.text(source.import_batch_id),sourceLabel:'Imported report',resultEvidenceStatus:'confirmed_report_row'};
  }

  async function savePreflightAiringReview(item,action) {
    const source=preflightReviewSource(item), id=item.review?.scheduleId,hash=item.review?.rowHash;
    if(!source||!id||!hash)throw Error('No unique source record or owning schedule. Refresh Preflight first.');
    // Re-read both records and use an optimistic update guard. No overwrite of
    // concurrent schedule edits or changed report results.
    const [{data:latest,error:se},{data:raw,error:re}]=await Promise.all([
      state.client.from('pledge_fundraiser_schedules').select('*').eq('id',id).maybeSingle(),
      state.client.from('pledge_program_airings_v2').select('*').eq('row_hash',hash)
    ]);
    if(se||re)throw se||re;
    if(!latest||!Array.isArray(raw)||raw.length!==1)throw Error('Saved schedule or unique imported record is no longer available.');
    const live=raw[0];
    const sourceFields=['row_hash','air_date','air_time','program_id','pledge_program_id','manual_match_program_id','imported_program_title','dollars','pledge_count','program_minutes','updated_at'];
    if(sourceFields.some(field=>String(live[field]??'')!==String(source[field]??'')))throw Error('The imported report row changed. Refresh and review it again.');
    const data=latest.schedule_data||{}, meta={...(data.meta||{})};
    const reviews={...(meta.preflightAiringReviews||{})};
    let placements=Array.isArray(data.placements)?data.placements:[];
    // One durable source-level decision for unlinked results. No false library
    // association is required; both import and Data Health recognize this state.
    const unlinked=!live.program_id&&!live.pledge_program_id&&!live.manual_match_program_id;
    if(unlinked&&((action==='regular'||action==='report-only')&&!item.review?.reviewed || action==='undo'&&live.match_method==='approved_unlinked')){
      const undo=action==='undo';
      if(!window.confirm(undo?'Reopen this report-only result for review?':'Keep this source result without a pledge library or calendar attribution? Original revenue is retained.'))return;
      if(undo&&reviews[hash])throw Error('This result also has a saved fundraiser review; reopen that review first in Data Management.');
      const now=new Date().toISOString();
      let q=state.client.from('pledge_program_airings_v2').update({match_method:undo?'manual_unlinked':'approved_unlinked',match_reason:undo?'Report-only decision reopened.':action==='regular'?'Confirmed regular programming; original source retained.':'Confirmed report-only; original source retained.',nola_code:null,updated_at:now}).eq('id',live.id).eq('row_hash',hash);
      q=live.updated_at==null?q.is('updated_at',null):q.eq('updated_at',live.updated_at);
      const result=await q.select('id');
      if(result.error)throw result.error;
      if(result.data?.length!==1)throw Error('The source changed or could not be saved.');
      closePreflightAiringReview();await loadData();renderPreflightReport();setStatus(undo?'Result reopened.':'Report-only result retained. No financial values changed.');return;
    }
    if(action==='add'){
      const p=preflightReviewPlacement(item,live,A.normalizeSchedule(latest));
      if(!p)throw Error('No safe, non-overlapping calendar placement can be created. Review the schedule manually.');
      if(!window.confirm('Add '+p.programTitle+' to '+latest.title+' on '+p.dateKey+' at '+String(Math.floor(p.startMinutes/60)).padStart(2,'0')+':'+String(p.startMinutes%60).padStart(2,'0')+' for '+p.lengthMinutes+' minutes? Confirm that this program actually aired in that pledge slot. No existing block will be changed.'))return;
      placements=[...placements,p];
      delete reviews[hash];
    }else if(action==='undo'){
      delete reviews[hash];
    }else if(action==='regular'||action==='report-only'){
      if(!window.confirm(action==='regular'?'Confirm this was regular programming, not a scheduled pledge airing? All imported dollars remain in the fundraiser totals.':'Confirm this is a legitimate imported result that should remain outside the pledge schedule? It will stay in fundraiser totals, but not start-time performance.'))return;
      reviews[hash]={disposition:action,fingerprint:item.review.fingerprint,reviewedAt:new Date().toISOString()};
    }else throw Error('Unknown review action.');
    meta.preflightAiringReviews=reviews;
    const {data:updated,error}=await state.client.from('pledge_fundraiser_schedules')
      .update({schedule_data:{...data,placements,meta},updated_at:new Date().toISOString()}).eq('id',id).eq('updated_at',latest.updated_at).select('id');
    if(error)throw error;
    if(!Array.isArray(updated)||updated.length!==1)throw Error('The schedule changed or write access was denied. Refresh before trying again.');
    closePreflightAiringReview();
    await loadData();
    renderPreflightReport();
    setStatus('Airing review saved. Imported financial records are unchanged.');
  }

  async function correctPreflightLibraryMatch(item,selectedId) {
    const source=preflightReviewSource(item),library=state.indexes.byId.get(String(selectedId));
    if(!source||!library||!source.row_hash||!source.id||Number(source.__source_row_count||1)>1)throw Error('Choose a valid library record for a unique imported row. Aggregated source observations must be reviewed in Data Management.');
    const {data:rows,error}=await state.client.from('pledge_program_airings_v2').select('*').eq('row_hash',source.row_hash);
    if(error)throw error;
    if(rows?.length!==1)throw Error('The source row is missing or duplicated. Refresh Preflight.');
    const live=rows[0];
    const fields=['id','updated_at','program_id','pledge_program_id','manual_match_program_id','air_date','air_time','imported_program_title','dollars','pledge_count'];
    if(fields.some(k=>String(live[k]??'')!==String(source[k]??'')))throw Error('The source row changed or represents multiple observations. Refresh and review.');
    if(!window.confirm('Link the imported title “'+(live.imported_program_title||live.title)+'” to “'+library.title+'”? This changes the library identity only, not the original report title, dates, money, or schedule.'))return;
    const id=Number(library.id);
    if(!Number.isSafeInteger(id)||id<=0)throw Error('Invalid Program Library ID.');
    const now=new Date().toISOString();
    const changes={program_id:id,pledge_program_id:String(id),manual_match_program_id:id,title:library.title,program_title:library.title,matched_library_title:library.title,nola_code:library.nola_code||null,match_method:'manual_library',match_reason:'Reviewed in Data Health / Preflight.',manual_match_label:library.title,is_manual_match:true,matched_at:now,updated_at:now,title_mismatch_flag:A.lookupKey(live.imported_program_title||live.title)!==A.lookupKey(library.title)};
    let query=state.client.from('pledge_program_airings_v2').update(changes).eq('id',live.id).eq('row_hash',live.row_hash);
    query=live.updated_at==null?query.is('updated_at',null):query.eq('updated_at',live.updated_at);
    const result=await query.select('id');
    if(result.error)throw result.error;
    if(result.data?.length!==1)throw Error('The source row changed or write access was denied.');
    closePreflightAiringReview();await loadData();renderPreflightReport();
    const next=[...preflightReviewItems.values()].find(x=>x.review?.rowHash===live.row_hash&&!x.review?.reviewed&&!x.review?.regular);
    if(next){openPreflightAiringReview(next);setStatus('Library corrected; complete the airing disposition below. Original report and revenue retained.');}
    else setStatus('Library match corrected. Original report and revenue retained. Review any remaining related calendar findings.');
  }

  function openPreflightAiringReview(item) {
    closePreflightAiringReview();
    const source=preflightReviewSource(item);
    const schedule=state.schedules.find(s=>s.id===item.review?.scheduleId);
    const editable=Boolean(source&&schedule&&!schedule.reportOnly&&item.review?.rowHash);
    const p=editable?preflightReviewPlacement(item,source,schedule):null;
    const libraryChoices=source&&source.id ? '<div style="margin-top:1rem"><label>Correct Program Library match <select data-review-library style="max-width:100%;width:min(100%,700px)"><option value="">Select the correct program…</option>'+state.library.slice().sort((a,b)=>String(a.title||'').localeCompare(String(b.title||''))).map(row=>'<option value="'+escapeHtml(String(row.id))+'"'+(String(row.id)===item.programId?' selected':'')+'>'+escapeHtml((row.title||'Untitled')+(row.nola_code?' · '+row.nola_code:'')+' · #'+row.id)+'</option>').join('')+'</select></label> <button type="button" class="report-button" data-save-review-library>Save corrected match</button></div>':'';
    const modal=document.createElement('div');
    modal.id='preflight-airing-review';
    modal.className='preflight-program-editor-backdrop';
    const actions=item.review?.reviewed
      ? '<button type="button" class="report-button" data-review-action="undo">Reopen issue</button>'
      : (p?'<button type="button" class="report-button primary" data-review-action="add">Add confirmed airing to calendar</button>':'')+
        '<button type="button" class="report-button" data-review-action="regular">Confirm regular programming</button><button type="button" class="report-button" data-review-action="report-only">Keep as report-only result</button>';
    modal.innerHTML='<section class="preflight-program-editor-modal" role="dialog" aria-modal="true" aria-label="Review imported airing"><header class="preflight-program-editor-head"><div><div class="report-kicker">Review imported airing</div><h2>'+escapeHtml(item.title)+'</h2></div><button type="button" class="report-button" data-review-close>Close</button></header><div style="padding:1rem;overflow:auto"><p>'+escapeHtml(item.detail)+'</p><p class="report-modal-note">'+(editable?'Choose an airing disposition only after confirming what aired. A correct library match does not by itself resolve an off-schedule result. No report dollars are changed.':'This row lacks a unique source or editable saved fundraiser. Use the existing data management tools to investigate.')+'</p>'+(p?'<p>Calendar addition: '+escapeHtml(p.dateKey+' · '+p.lengthMinutes+' minutes · '+p.programTitle)+'</p>':'')+'<div class="report-modal-actions" style="flex-wrap:wrap">'+(editable?actions:'')+'<a class="report-button" href="./?workspace=imports" target="_blank" rel="noopener">Correct import match in Data Management</a><a class="report-button" href="'+escapeHtml(preflightSchedulerHref(item.review?.scheduleId,item.imported?.dateKey,item.imported?.startMinutes))+'" target="_blank" rel="noopener">Open Scheduler</a><button type="button" class="report-button" data-review-refresh>Refresh Preflight</button></div>'+libraryChoices+'<p data-review-status role="status"></p></div></section>';
    document.body.append(modal);
    modal.querySelector('[data-review-close]').addEventListener('click',closePreflightAiringReview);
    modal.addEventListener('click',event=>{if(event.target===modal)closePreflightAiringReview();});
    modal.querySelector('[data-review-refresh]').addEventListener('click',async()=>{closePreflightAiringReview();await loadData();renderPreflightReport();});
    modal.querySelectorAll('[data-review-action]').forEach(button=>button.addEventListener('click',async()=>{
      const buttons=[...modal.querySelectorAll('[data-review-action]')];buttons.forEach(b=>b.disabled=true);
      try{await savePreflightAiringReview(item,button.dataset.reviewAction);}
      catch(error){const status=modal.querySelector('[data-review-status]');if(status)status.textContent=error.message||String(error);}
      finally{buttons.forEach(b=>b.disabled=false);}
    }));
    modal.querySelector('[data-save-review-library]')?.addEventListener('click',async(event)=>{
      const button=event.currentTarget;button.disabled=true;
      try{await correctPreflightLibraryMatch(item,modal.querySelector('[data-review-library]').value);}
      catch(error){modal.querySelector('[data-review-status]').textContent=error.message||String(error);}
      finally{button.disabled=false;}
    });
    modal.querySelector('[data-review-close]').focus();
  }

  let preflightRepairItems=new Map(), preflightRepairKeys=new Map();
  function preflightSchedulerHref(id,date='',minutes=null) {
    const p=new URLSearchParams({workspace:'scheduling'});
    if(id)p.set('scheduleId',id);
    if(date&&minutes!=null&&Number.isFinite(Number(minutes))){p.set('slotDate',date);p.set('slotMinutes',String(minutes));}
    return './?'+p.toString();
  }
  function preflightScheduleLink(schedule,repair={}) {
    return '<a class="report-button" target="_blank" rel="noopener" href="'+escapeHtml(preflightSchedulerHref(schedule.id,repair.dateKey,repair.startMinutes))+'">'+escapeHtml(schedule.title+' · '+schedule.startDate+'–'+schedule.endDate)+'</a>';
  }
  function preflightRepairSchedules(repair) {
    const rows=state.rawSchedules||state.schedules;
    return rows.filter(s=>repair.type==='duplicate-review'?s.startDate===repair.startDate&&s.endDate===repair.endDate:(repair.scheduleIds||[repair.scheduleId]).includes(s.id));
  }
  async function savePreflightChannel(repair,tracked) {
    if(!['online','mail'].includes(repair.channel))throw Error('Invalid channel.');
    const {data:latest,error}=await state.client.from('pledge_fundraiser_schedules').select('*').eq('id',repair.scheduleId).maybeSingle();
    if(error)throw error;
    if(!latest)throw Error('The fundraiser is unavailable. Refresh Preflight.');
    const data=latest.schedule_data||{},key=repair.channel+'Tracked',amount=Number(data[repair.channel+'Dollars']||0);
    if(amount!==0||data[key]!==undefined||data.meta?.[key]!==undefined)throw Error('Channel tracking or amount has changed. Refresh and review.');
    const next={...data,financialEdit:{expectedRevision:Number(data.meta?.financialRevision||0),patch:{[key]:tracked}}};
    const result=await state.client.from('pledge_fundraiser_schedules').update({schedule_data:next,updated_at:new Date().toISOString()}).eq('id',latest.id).eq('updated_at',latest.updated_at).select('id');
    if(result.error)throw result.error;
    if(result.data?.length!==1)throw Error('The fundraiser changed or could not be saved.');
    closePreflightAiringReview();await loadData();renderPreflightReport();setStatus('Channel tracking corrected. No financial amounts changed.');
  }
  async function saveStaleZeroLink(repair) {
    const {data:latest,error}=await state.client.from('pledge_fundraiser_schedules').select('*').eq('id',repair.scheduleId).maybeSingle();
    if(error)throw error;
    if(!latest)throw Error('Fundraiser not found.');
    const data=latest.schedule_data||{}, placements=Array.isArray(data.placements)?data.placements:[];
    const matches=placements.filter(p=>String(p.sourceAiringHash||p.source_airing_hash||'')===repair.rowHash&&(!repair.placementId||String(p.id)===String(repair.placementId))&&String(p.dateKey)===String(repair.dateKey)&&Number(p.startMinutes)===Number(repair.startMinutes)&&String(p.programId||p.program_id||'')===repair.programId);
    if(matches.length!==1)throw Error('The airing changed or is ambiguous. Refresh checks.');
    const p=matches[0];
    const raw=await fetchAll('pledge_program_airings_v2','*','air_date');
    if(raw.some(row=>String(row.row_hash||'')===repair.rowHash&&(Number(row.dollars??row.contribution_amount??0)!==0||Number(row.pledge_count||0)!==0)))throw Error('The old source has nonzero results. Review manually.');
    const schedule=A.normalizeSchedule(latest);
    const normalized=schedule.placements.find(x=>String(x.sourceAiringHash||x.source_airing_hash||'')===repair.rowHash&&String(x.id||'')===String(p.id||'')&&String(x.dateKey)===String(p.dateKey)&&Number(x.startMinutes)===Number(p.startMinutes));
    const current=A.canonicalizeImportedAirings(raw);
    if(current.some(row=>String(row.row_hash||'')===repair.rowHash))throw Error('The source is no longer stale. Refresh checks.');
    const resolution=A.staleZeroResolution(schedule,normalized,current,state.indexes);
    if(!resolution||resolution.kind!==repair.zeroFix)throw Error('A safe zero repair is no longer available. Review the source and calendar.');
    const now=new Date().toISOString(), nextPlacement={...p,sourceAiringHash:'',source_airing_hash:'',sourceImportBatchId:'',sourceName:'',sourceLabel:'',importedFromReport:false,importedBroadcastDollars:0,importedPledges:0,importedBroadcastPledges:0,resultEvidenceStatus:'missing_report_row',manualResultRecorded:true,manualBroadcastDollars:0,manualPledgeCount:0,manualResultUpdatedAt:now,staleSourceRepair:{previousHash:repair.rowHash,repairedAt:now,method:resolution.kind}};
    if(resolution.kind==='relink'){
      const row=resolution.row;
      Object.assign(nextPlacement,{sourceAiringHash:row.row_hash,sourceImportBatchId:row.import_batch_id||'',sourceName:row.source_file_name||'',sourceLabel:'Imported report',importedFromReport:true,resultEvidenceStatus:'confirmed_report_row',manualResultRecorded:false,manualResultUpdatedAt:''});
    }
    const next={...data,placements:placements.map(x=>x===p?nextPlacement:x)};
    const result=await state.client.from('pledge_fundraiser_schedules').update({schedule_data:next,updated_at:now}).eq('id',latest.id).eq('updated_at',latest.updated_at).select('id');
    if(result.error)throw result.error;
    if(result.data?.length!==1)throw Error('The fundraiser changed or could not be saved.');
    closePreflightAiringReview();await loadData();renderPreflightReport();setStatus(resolution.kind==='relink'?'Reconnected to the current zero-dollar report row.':'Stale link removed; confirmed manual zero saved. No report totals changed.');
  }
  function recoveryPlacement(schedule,repair) {
    const matches=(schedule?.placements||[]).filter(p=>String(p.sourceAiringHash||p.source_airing_hash||'')===repair.rowHash&&(!repair.placementId||String(p.id)===String(repair.placementId))&&String(p.dateKey)===String(repair.dateKey)&&Number(p.startMinutes)===Number(repair.startMinutes)&&String(p.programId||p.program_id||'')===repair.programId);
    return matches.length===1?matches[0]:null;
  }
  function recoveryClock(minutes) {
    return String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0')+':00';
  }
  function staleRecoveryMarkup(repair,schedule) {
    const p=recoveryPlacement(schedule,repair);
    if(!p)return '<p>The placement changed. Refresh this check.</p>';
    const plan=A.staleLinkRecoveryPlan(schedule,p,state.airings,state.indexes);
    const heading='<h3>Recover the exact airing</h3><p>'+escapeHtml(p.dateKey+' · '+recoveryClock(Number(p.startMinutes))+' · '+p.programTitle+' · saved '+money(Number(p.importedBroadcastDollars||0)))+'</p>';
    if(plan.kind==='blocked')return heading+'<p>'+escapeHtml(plan.reason)+'</p>'+((plan.candidates||[]).map(row=>'<p>'+escapeHtml(A.importedTitle(row)+' · '+(row.air_time||'')+' · '+money(Number(row.dollars||0)))+'</p>').join(''));
    if(plan.kind==='relink')return heading+'<p>Current report: '+escapeHtml(A.importedTitle(plan.row)+' · '+money(Number(plan.row.dollars||0))+' · '+String(plan.row.pledge_count??'unknown')+' pledges')+'</p><button type="button" class="report-button primary" data-stale-recover="relink">Relink existing report result</button>';
    const stations=[...new Set(state.airings.filter(row=>row.source_file_name===p.sourceName).map(row=>row.station).filter(Boolean))];
    const input=(label,key,value,type='text',extra='')=>'<label style="display:block">'+label+'<input style="display:block;width:min(100%,360px);box-sizing:border-box" data-recovery-field="'+key+'" type="'+type+'" value="'+escapeHtml(String(value??''))+'" '+extra+'></label>';
    return heading+'<p>No current report row occupies this slot. Restore just this verified source entry, using the original report. The saved source link will be reused; the remaining report records will not be changed.</p><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">'+
      input('Original report title','title','')+input('Original NOLA','nola',plan.library.nola_code||'')+input('Report station','station',stations.length===1?stations[0]:'')+input('Report dollars','dollars',p.importedBroadcastDollars,'number','min="0" step="0.01"')+input('Pledges','pledges','','number','min="0" step="1"')+input('Report minutes','minutes','','number','min="0" step="1"')+input('Sustainers (if recorded)','sustainers','','number','min="0" step="1"')+input('Source report filename','file',p.sourceName||'')+input('Verification / source note','note','')+'</div><p><label><input type="checkbox" data-recovery-verified> I verified these values against the source report.</label></p><button type="button" class="report-button primary" data-stale-recover="restore">Restore verified report result</button>';
  }
  function recoverySourcePayload(plan,p,schedule,fields) {
    const required=['title','nola','station','dollars','pledges','minutes','file','note'];
    if(required.some(key=>!String(fields[key]??'').trim()))throw Error('Enter all required source details and a verification note. Sustainers may be blank if not reported.');
    const dollars=Number(fields.dollars),pledges=Number(fields.pledges),minutes=Number(fields.minutes),sustainers=String(fields.sustainers??'').trim()===''?null:Number(fields.sustainers);
    if(!Number.isFinite(dollars)||dollars<0||![pledges,minutes].every(n=>Number.isInteger(n)&&n>=0)||sustainers!==null&&(!Number.isInteger(sustainers)||sustainers<0||sustainers>pledges))throw Error('Check the amounts and whole-number counts.');
    const pid=Number(plan.library.id),time=recoveryClock(plan.start),now=new Date().toISOString();
    if(!Number.isSafeInteger(pid)||pid<=0)throw Error('Invalid library identity.');
    const title=fields.title.trim(),nola=fields.nola.trim(),station=fields.station.trim();
    return {row_hash:plan.hash,program_id:pid,pledge_program_id:String(pid),manual_match_program_id:pid,title:plan.library.title,program_title:plan.library.title,matched_library_title:plan.library.title,imported_program_title:title,nola_code:plan.library.nola_code||null,station,air_date:plan.date,air_time:time,aired_at:new Date(plan.date+'T'+time).toISOString(),dollars:Math.round(dollars*100)/100,pledge_count:pledges,program_minutes:minutes,sustainer_count:sustainers,source_file_name:fields.file.trim(),source_report_type:'airings',import_batch_id:p.sourceImportBatchId||null,fundraiser_label:p.fundraiserLabel||schedule.title,drive_start_date:schedule.startDate,drive_end_date:schedule.endDate,match_method:'schedule_verified',match_reason:'Restored verified missing report row in Data Health: '+fields.note.trim(),title_mismatch_flag:A.lookupKey(title)!==A.lookupKey(plan.library.title),is_manual_match:true,manual_match_label:plan.library.title,matched_at:now,updated_at:now,raw_payload:{station,air_date:plan.date,air_time:time,nola,program_title:title,dollars:Math.round(dollars*100)/100,pledges,program_minutes:minutes,sustainers,recovery:{kind:'verified_report_transcription',previous_hash:plan.hash,verified_at:now,verification_note:fields.note.trim()}}};
  }
  async function saveStaleRecovery(repair,action,fields={}) {
    const {data:latest,error}=await state.client.from('pledge_fundraiser_schedules').select('*').eq('id',repair.scheduleId).maybeSingle();
    if(error)throw error;
    if(!latest)throw Error('Fundraiser not found.');
    const schedule=A.normalizeSchedule(latest),p=recoveryPlacement(schedule,repair);
    if(!p)throw Error('The airing changed. Refresh checks.');
    const [raw,library,schedules]=await Promise.all([fetchAll('pledge_program_airings_v2','*','air_date'),fetchAll('pledge_programs_v2','*'),fetchAll('pledge_fundraiser_schedules','id,start_date,end_date,schedule_data')]);
    const current=A.canonicalizeImportedAirings(raw),plan=A.staleLinkRecoveryPlan(schedule,p,current,A.buildLibraryIndexes(library));
    if(plan.kind!==action)throw Error(plan.reason||'Source availability changed. Refresh checks.');
    if(action==='restore'){
      if(raw.some(row=>String(row.row_hash||'')===repair.rowHash||A.importedDateKey(row)===plan.date&&A.importedStartMinutes(row)===plan.start&&!isNonSpecificLabel(A.importedTitle(row))))throw Error('An underlying source row already exists at this time. Refresh or reconcile it instead.');
      if(schedules.some(s=>s.id!==latest.id&&(s.schedule_data?.placements||[]).some(x=>String(x.sourceAiringHash||x.source_airing_hash||'')===repair.rowHash)))throw Error('Another fundraiser refers to this source. Resolve ownership first.');
      const payload=recoverySourcePayload(plan,p,schedule,fields);
      if(!window.confirm('Restore the verified source result of '+money(payload.dollars)+' and '+payload.pledge_count+' pledges for '+plan.library.title+'? This adds the missing report record, not a second calendar airing.'))return;
      const {data:unchanged,error:checkError}=await state.client.from('pledge_fundraiser_schedules').select('id').eq('id',latest.id).eq('updated_at',latest.updated_at).maybeSingle();
      if(checkError||!unchanged)throw Error('The fundraiser changed. Refresh and retry.');
      const result=await state.client.from('pledge_program_airings_v2').insert(payload).select('id,row_hash');
      if(result.error)throw result.error;
      if(result.data?.length!==1)throw Error('The restored result could not be verified.');
    } else {
      const row=plan.row;
      if(schedules.some(s=>s.id!==latest.id&&(s.schedule_data?.placements||[]).some(x=>String(x.sourceAiringHash||x.source_airing_hash||'')===String(row.row_hash))))throw Error('Replacement source already belongs to another fundraiser.');
      if(!window.confirm('Reconnect this airing to the current report result of '+money(Number(row.dollars||0))+'? No report dollars will be edited.'))return;
      const now=new Date().toISOString(),data=latest.schedule_data||{};
      const next={...data,placements:schedule.placements.map(x=>x===p?{...x,sourceAiringHash:row.row_hash,source_airing_hash:'',importedFromReport:true,sourceLabel:'Imported report',sourceName:row.source_file_name||'',sourceImportBatchId:row.import_batch_id||'',importedBroadcastDollars:Number(row.dollars||0),importedPledges:Number(row.pledge_count||0),importedBroadcastPledges:Number(row.pledge_count||0),resultEvidenceStatus:'confirmed_report_row',staleSourceRepair:{previousHash:repair.rowHash,repairedAt:now,method:'relink'}}:x)};
      const result=await state.client.from('pledge_fundraiser_schedules').update({schedule_data:next,updated_at:now}).eq('id',latest.id).eq('updated_at',latest.updated_at).select('id');
      if(result.error)throw result.error;
      if(result.data?.length!==1)throw Error('The fundraiser changed or could not be saved.');
    }
    closePreflightAiringReview();await loadData();renderPreflightReport();setStatus(action==='restore'?'Verified report row restored. Fundraiser and program totals recalculated.':'Current report result relinked. No source revenue edited.');
  }
  async function savePreflightManualResult(repair,dollars,pledges) {
    if(!Number.isFinite(dollars)||dollars<0||!Number.isInteger(pledges)||pledges<0)throw Error('Enter nonnegative dollars and a whole number of pledges.');
    const {data:latest,error}=await state.client.from('pledge_fundraiser_schedules').select('*').eq('id',repair.scheduleId).maybeSingle();
    if(error)throw error;
    if(!latest)throw Error('Saved fundraiser is unavailable.');
    const data=latest.schedule_data||{}, placements=Array.isArray(data.placements)?data.placements:[];
    const matches=placements.filter(p=>!p.isNonPledge&&!p.isPlaceholder&&String(p.dateKey)===String(repair.dateKey)&&Number(p.startMinutes)===Number(repair.startMinutes)&&String(p.programId||'')===String(repair.programId||''));
    if(matches.length!==1)throw Error('No unique scheduled pledge airing. Refresh or open the Scheduler.');
    const p=matches[0];
    if(p.manualResultRecorded||p.sourceAiringHash)throw Error('This airing already has a saved result or source link. Refresh and review.');
    // Check the live imported rows as well; report results always take precedence.
    const raw=await fetchAll('pledge_program_airings_v2','*','air_date');
    const current=A.canonicalizeImportedAirings(raw);
    const analysis=A.analyzeSchedule(strictReportDateSchedule(A.normalizeSchedule(latest),new Set([repair.dateKey])),current,state.indexes);
    const finding=analysis.placementRows.filter(row=>row.countsTowardScheduleMinutes!==false&&row.dateKey===repair.dateKey&&Number(row.startMinutes)===Number(repair.startMinutes)&&String(row.programId||'')===String(repair.programId||''));
    if(finding.length!==1||finding[0].known)throw Error('A report or other confirmed result is now available. Refresh checks.');
    if(!window.confirm('Confirm '+dollars.toFixed(2)+' Broadcast dollars and '+pledges+' pledges for this exact airing?'))return;
    const next={...data,placements:placements.map(x=>x===p?{...x,manualResultRecorded:true,manualBroadcastDollars:Math.round(dollars*100)/100,manualPledgeCount:pledges,manualResultUpdatedAt:new Date().toISOString()}:x)};
    const result=await state.client.from('pledge_fundraiser_schedules').update({schedule_data:next,updated_at:new Date().toISOString()}).eq('id',latest.id).eq('updated_at',latest.updated_at).select('id');
    if(result.error)throw result.error;
    if(result.data?.length!==1)throw Error('The fundraiser changed or could not be saved. Refresh and retry.');
    closePreflightAiringReview();await loadData();renderPreflightReport();setStatus('Confirmed manual Broadcast result saved.');
  }
  function openPreflightCheckRepair(item) {
    closePreflightAiringReview();
    const repair=item.repair||{},schedules=preflightRepairSchedules(repair);
    const instructions={
      'schedule-review':'Compare the saved fundraiser with its imported report rows in Fundraiser reconciliation. Correct the underlying attachment or manual result; then refresh this check.',
      'ownership-review':'Review the actual dates of each affected fundraiser. Correct an erroneous date range only after verifying the original report. Do not merge unrelated drives.',
      'duplicate-review':'These are the separate saved records sharing the date range. Compare their contents and retain the authoritative record using the Scheduler. No automatic deletion or merge is performed.',
      'manual-result':'Enter the confirmed Broadcast result for this exact airing. Use Confirm $0 only if you have verified that no donations were received.',
      'duration-review':'Correct the program runtime in the Library or the actual airing length in the Scheduler. Do not estimate an unknown duration.',
      'stale-link':'Reconnect an existing report row, or restore a missing verified result below. Do not reimport the entire report.',
      'import-review':'Open the imported-row match review and select the correct Library record. Do not merge distinct titles based on a shared series code.',
      'channel-tracking':'Choose whether this channel was actually tracked for this fundraiser. The existing $0 amount is unchanged.'
    };
    const channel=repair.type==='channel-tracking'&&schedules.length===1;
    const manual=repair.type==='manual-result'&&schedules.length===1;
    const stale=repair.type==='stale-link'&&schedules.length===1;
    const modal=document.createElement('div');modal.id='preflight-airing-review';modal.className='preflight-program-editor-backdrop';
    modal.innerHTML='<section class="preflight-program-editor-modal" role="dialog" aria-modal="true" aria-label="Resolve Data Health finding"><header class="preflight-program-editor-head"><div><div class="report-kicker">Resolve Data Health finding</div><h2>'+escapeHtml(item.title||'Review finding')+'</h2></div><button type="button" class="report-button" data-review-close>Close</button></header><div style="padding:1rem;overflow:auto"><p>'+escapeHtml(item.detail||'')+'</p><p>'+escapeHtml(instructions[repair.type]||'Review the underlying records before making a correction.')+'</p><div class="report-modal-actions" style="flex-wrap:wrap">'+(channel?'<button type="button" class="report-button primary" data-channel-choice="true">Tracked — $0</button><button type="button" class="report-button" data-channel-choice="false">N/A — not tracked</button>':'')+(manual?'<button type="button" class="report-button primary" data-manual-zero>Confirm $0</button> <label>Broadcast $ <input type="number" min="0" step="0.01" data-manual-dollars style="width:100px"></label> <label>Pledges <input type="number" min="0" step="1" data-manual-pledges style="width:80px"></label> <button type="button" class="report-button" data-manual-save>Save confirmed result</button>':'')+(item.programId?'<button type="button" class="report-button" data-review-program>Edit Library program</button>':'')+schedules.map(s=>preflightScheduleLink(s,repair)).join('')+'<a class="report-button" href="./?workspace=imports" target="_blank" rel="noopener">Open Data Management</a><button type="button" class="report-button" data-review-refresh>Refresh Preflight</button></div>'+(stale?staleRecoveryMarkup(repair,schedules[0]):'')+'<p data-review-status role="status"></p></div></section>';
    document.body.append(modal);
    modal.querySelector('[data-review-close]').addEventListener('click',closePreflightAiringReview);
    modal.addEventListener('click',event=>{if(event.target===modal)closePreflightAiringReview();});
    modal.querySelector('[data-review-refresh]').addEventListener('click',async()=>{closePreflightAiringReview();await loadData();renderPreflightReport();});
    modal.querySelector('[data-review-program]')?.addEventListener('click',()=>{closePreflightAiringReview();openPreflightProgramEditor(item.programId,item.title);});
    modal.querySelector('[data-stale-recover]')?.addEventListener('click',async event=>{
      const button=event.currentTarget,action=button.dataset.staleRecover,status=modal.querySelector('[data-review-status]'),fields={};
      if(action==='restore'&&!modal.querySelector('[data-recovery-verified]')?.checked){status.textContent='Verify the original report before restoring its result.';return;}
      modal.querySelectorAll('[data-recovery-field]').forEach(el=>{fields[el.dataset.recoveryField]=el.value;});
      button.disabled=true;
      try{await saveStaleRecovery(repair,action,fields);}
      catch(error){status.textContent=error.message||String(error);}
      finally{button.disabled=false;}
    });
    if(manual) {
      const save=async(zero)=>{
        const status=modal.querySelector('[data-review-status]');
        const buttons=[...modal.querySelectorAll('[data-manual-zero],[data-manual-save]')];
        const d=modal.querySelector('[data-manual-dollars]'),p=modal.querySelector('[data-manual-pledges]');
        if(!zero&&(!d.value.trim()||!p.value.trim())){status.textContent='Enter both dollars and pledges, or explicitly confirm $0.';return;}
        buttons.forEach(b=>b.disabled=true);
        try{await savePreflightManualResult(repair,zero?0:Number(d.value),zero?0:Number(p.value));}
        catch(error){status.textContent=error.message||String(error);}
        finally{buttons.forEach(b=>b.disabled=false);}
      };
      modal.querySelector('[data-manual-zero]').addEventListener('click',()=>void save(true));
      modal.querySelector('[data-manual-save]').addEventListener('click',()=>void save(false));
    }
    modal.querySelectorAll('[data-channel-choice]').forEach(button=>button.addEventListener('click',async()=>{
      const buttons=[...modal.querySelectorAll('[data-channel-choice]')];buttons.forEach(b=>b.disabled=true);
      try{await savePreflightChannel(repair,button.dataset.channelChoice==='true');}
      catch(error){modal.querySelector('[data-review-status]').textContent=error.message||String(error);}
      finally{buttons.forEach(b=>b.disabled=false);}
    }));
    modal.querySelector('[data-review-close]').focus();
  }

  function preflightNeedsReview(check) {return check.severity!=='info'&&Number(check.count)>0;}
  function preflightGroupMarkup(checks,expanded={}) {
    const review=checks.filter(preflightNeedsReview),passed=checks.filter(c=>!preflightNeedsReview(c));
    const group=(id,label,rows,open)=>'<details class="preflight-check-group" data-preflight-group="'+id+'"'+(open?' open':'')+'><summary>'+escapeHtml(label)+' · '+escapeHtml(count(rows.length))+'</summary><div class="preflight-checks">'+(rows.map(preflightCheckMarkup).join('')||'<p>No reports in this section.</p>')+'</div></details>';
    return group('review','Reports that need to be Reviewed',review,expanded.review!==false)+group('passed','Reports that have Passed',passed,expanded.passed===true);
  }

  function bindPreflightProgramEditor() {
    const output = $('#report-output');
    if (!output || output.dataset.preflightEditorBound === 'true') return;
    output.dataset.preflightEditorBound = 'true';
    output.addEventListener('click', (event) => {
      const zeroRepair=event.target?.closest?.('[data-preflight-stale-zero]');
      if(zeroRepair){
        const item=preflightRepairItems.get(zeroRepair.dataset.preflightStaleZero);
        if(!item?.repair?.zeroFix)return;
        zeroRepair.disabled=true;
        void saveStaleZeroLink(item.repair).catch(error=>setStatus(error.message||String(error),'warn')).finally(()=>{zeroRepair.disabled=false;});
        return;
      }
      const checkRepair=event.target?.closest?.('[data-preflight-check-repair]');
      if(checkRepair){const item=preflightRepairItems.get(checkRepair.dataset.preflightCheckRepair);if(item)openPreflightCheckRepair(item);return;}
      const rowReview=event.target?.closest?.('[data-preflight-airing-review]');
      if(rowReview){const item=preflightReviewItems.get(rowReview.dataset.preflightAiringReview);if(item)openPreflightAiringReview(item);return;}
      const repairButton = event.target?.closest?.('[data-preflight-repair-start]');
      if (repairButton) {
        previewPreflightScheduleRepair(repairButton.getAttribute('data-preflight-repair-start') || '', repairButton.getAttribute('data-preflight-repair-end') || '');
        return;
      }
      const button = event.target?.closest?.('[data-preflight-program-id]');
      if (!button) return;
      openPreflightProgramEditor(button.getAttribute('data-preflight-program-id') || '', button.getAttribute('data-preflight-program-title') || button.textContent || '');
    });
    document.addEventListener('keydown', (event) => {
      if(event.key==='Escape'&&document.getElementById('preflight-airing-review')){event.preventDefault();closePreflightAiringReview();return;}
      if (event.key === 'Escape' && !document.getElementById('preflight-program-editor-backdrop')?.classList.contains('hidden')) {
        event.preventDefault();
        void closePreflightProgramEditor();
      }
    });
  }

  const importReviewToken = new URLSearchParams(window.location.search).get('importReview');
  const importReviewDates = (() => {
    if (!importReviewToken || !/^[a-zA-Z0-9-]+$/.test(importReviewToken)) return null;
    try {
      const dates=JSON.parse(sessionStorage.getItem('wnmu-import-review:'+importReviewToken)||'null');
      return Array.isArray(dates)&&dates.length&&dates.every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)) ? new Set(dates) : null;
    } catch (_) {return null;}
  })();
  function strictReportDateSchedule(schedule,dates) {
    return {...schedule,placements:(schedule.placements||[]).map(p=>dates.has(p.dateKey)?{...p,resultEvidenceStatus:'missing_report_row'}:p)};
  }
  function scopedImportHealth(health) {
    if (!importReviewDates) return health;
    const today = A.dateKey(new Date());
    const checks = health.checks.filter(c=>['unknown-results','unmatched-imported','reviewed-imported','schedule-coverage','multiple-fundraiser-ownership','stale-hashes'].includes(c.id)).map(c=>{
      const details=(c.details||[]).filter(item=>{
        if(c.id==='schedule-coverage') return [...importReviewDates].some(date=>date>=item.repair?.startDate&&date<=item.repair?.endDate);
        const date=item.imported?.dateKey||item.repair?.dateKey;
        return importReviewDates.has(date) && (c.id!=='unknown-results'||date<today);
      });
      return {...c,details,count:details.length,startTimeBreakdown:[],
        summary:c.id==='unknown-results'?'Missing confirmed Broadcast results for completed dates in this report.':c.id==='unmatched-imported'?'Imported airings on these report dates that still need reconciliation to the calendar.':c.summary};
    });
    const failures=checks.filter(c=>c.severity==='fail'&&c.count>0).length;
    return {...health,checks,failures,warnings:0,status:failures?'review':'pass'};
  }
  function preflightControls() {
    $('#report-controls').innerHTML = `<div class="report-control-row"><div class="historical-control-copy"><strong>Full historical dataset</strong><span>Preflight uses the same saved schedules, imported pledge results, and Program Library records as the reports.</span></div><button type="button" class="report-button" id="preflight-refresh">Refresh checks</button><button type="button" class="report-button" id="report-print">Print preflight</button></div>`;
    $('#report-print')?.addEventListener('click', () => window.print());
    $('#preflight-refresh')?.addEventListener('click',async()=>{try{await loadData();renderPreflightReport();}catch(error){setStatus(error.message||String(error),'warn');}});
    let printGroups=[];
    window.addEventListener('beforeprint',()=>{printGroups=[...document.querySelectorAll('[data-preflight-group]')].map(node=>({node,open:node.open}));printGroups.forEach(({node})=>node.open=true);});
    window.addEventListener('afterprint',()=>{printGroups.forEach(({node,open})=>node.open=open);printGroups=[];});
  }

  function preflightCheckMarkup(check) {
    const statusLabel = check.severity === 'fail'
      ? (check.count ? 'Needs attention' : 'Pass')
      : check.severity === 'warn'
        ? (check.count ? 'Warning' : 'Clear')
        : 'Information';
    const details = Array.isArray(check.details) ? check.details : [];
    const detailItemMarkup = (item) => {
      if (!item || typeof item !== 'object') return escapeHtml(item);
      const title = A.text(item.title || '');
      const programId = A.text(item.programId || '');
      const detail = A.text(item.detail || item.text || '');
      const mismatchTypes = Array.isArray(item.mismatchTypes) ? item.mismatchTypes.filter(Boolean) : [];
      const repair = item.repair && typeof item.repair === 'object' ? item.repair : null;
      const titleMarkup = programId && title
        ? `<button type="button" class="preflight-program-link" data-preflight-program-id="${escapeHtml(programId)}" data-preflight-program-title="${escapeHtml(title)}" title="Edit ${escapeHtml(title)}">${escapeHtml(title)}</button>`
        : escapeHtml(title);
      const tags = mismatchTypes.length ? `<span class="preflight-mismatch-tags">${mismatchTypes.map((type) => `<span class="preflight-mismatch-tag">${escapeHtml(type)}</span>`).join('')}</span>` : '';
      const repairMarkup = repair?.type === 'create-missing-schedule' && repair.startDate
        ? `<button type="button" class="report-button preflight-repair-button" data-preflight-repair-start="${escapeHtml(repair.startDate)}" data-preflight-repair-end="${escapeHtml(repair.endDate || repair.startDate)}">Preview schedule repair</button>`
        : repair?.type ? '<button type="button" class="report-button preflight-repair-button" data-preflight-check-repair="'+escapeHtml(String(preflightRepairKeys.get(item)||''))+'">Resolve finding</button>' : '';
      const zeroMarkup=repair?.type==='stale-link'&&repair.zeroFix?'<button type="button" class="report-button primary preflight-repair-button" data-preflight-stale-zero="'+escapeHtml(String(preflightRepairKeys.get(item)||''))+'">'+(repair.zeroFix==='relink'?'Relink $0 result':'Confirm $0 and clear stale link')+'</button>':'';
      const reviewMarkup=item.review&&!item.review.regular||item.review?.reviewed ? '<button type="button" class="report-button preflight-repair-button" data-preflight-airing-review="'+escapeHtml(preflightReviewKey(item))+'">'+(item.review.reviewed?'Review decision':'Review result')+'</button>':'';
      return `<span class="preflight-detail-line">${titleMarkup}${tags}${detail ? `<span class="preflight-detail-copy">${escapeHtml(detail)}</span>` : ''}${zeroMarkup}${repairMarkup}${reviewMarkup}</span>` || '—';
    };
    const detailMarkup = details.length
      ? `<details ${check.severity !== 'info' && check.count ? 'open' : ''}><summary>${escapeHtml(count(details.length))} detail${details.length === 1 ? '' : 's'}</summary><ul>${details.map((item) => `<li>${detailItemMarkup(item)}</li>`).join('')}</ul></details>`
      : '';
    const startTimeBreakdown = Array.isArray(check.startTimeBreakdown) ? check.startTimeBreakdown : [];
    const startTimeMarkup = startTimeBreakdown.length
      ? `<div class="preflight-detail-line"><strong>Unmatched rows by reported start time</strong><span class="preflight-mismatch-tags">${startTimeBreakdown.map((item) => `<span class="preflight-mismatch-tag">${escapeHtml(item.label)} · ${escapeHtml(count(item.count))}</span>`).join('')}</span></div>`
      : '';
    return `<section class="preflight-check severity-${escapeHtml(check.severity)} ${check.count ? 'has-findings' : 'clear'}"><div class="preflight-check-head"><div><h2>${escapeHtml(check.label)}</h2><p>${escapeHtml(check.summary)}</p></div><span class="preflight-status">${escapeHtml(statusLabel)}${check.count ? ` · ${escapeHtml(count(check.count))}` : ''}</span></div>${startTimeMarkup}${detailMarkup}</section>`;
  }

  function renderPreflightReport() {
    const analyses = importReviewDates
      ? historicalAnalyses().map(a=>A.analyzeSchedule(strictReportDateSchedule(a.schedule,importReviewDates),state.airings,state.indexes))
      : historicalAnalyses();
    const health = scopedImportHealth(A.dataHealthReport(state.schedules, analyses, state.airings, state.library));
    preflightReviewItems=new Map(health.checks.flatMap(check=>check.details||[]).filter(item=>item?.review).map(item=>[preflightReviewKey(item),item]));
    if (!importReviewDates && state.supersededAiringsCount > 0) {
      health.checks.unshift({
        id: 'superseded-imports',
        label: 'Superseded imported observations',
        severity: 'info',
        summary: 'Older duplicate/superseded imported observations were ignored before reports and Preflight analyzed the current pledge history.',
        count: state.supersededAiringsCount,
        details: [`${count(state.supersededAiringsCount)} of ${count(state.rawAiringsCount)} raw imported rows were superseded by a newer observation with the same station/program/date/time identity.`]
      });
    }
    preflightRepairItems=new Map(health.checks.flatMap(check=>check.details||[]).filter(item=>item?.repair&&item.repair.type!=='create-missing-schedule').map((item,i)=>[String(i+1),item]));
    preflightRepairKeys=new Map([...preflightRepairItems].map(([key,item])=>[item,key]));
    const expanded=Object.fromEntries([...document.querySelectorAll('[data-preflight-group]')].map(node=>[node.dataset.preflightGroup,node.open]));
    const passed = health.status === 'pass' && !health.warnings;
    const headline = passed ? 'PASS' : 'REVIEW REQUIRED';
    const bannerCopy = passed
      ? (health.warnings ? `No blocking report-data defects detected. ${health.warnings} warning categor${health.warnings === 1 ? 'y' : 'ies'} remains for cleanup or verification.` : 'No blocking report-data defects or warnings were detected.')
      : `${health.failures} blocking check${health.failures===1?'':'s'} and ${health.warnings} warning categor${health.warnings===1?'y':'ies'} require review.`;
    const metrics = health.metrics || {};
    if (importReviewDates && window.parent!==window) {
      window.parent.postMessage({type:'wnmu-import-review-status',token:importReviewToken,remaining:health.checks.filter(preflightNeedsReview).reduce((n,c)=>n+c.count,0)},window.location.origin);
    }
    $('#report-output').innerHTML = `<article class="one-sheet preflight-sheet">
      <header class="sheet-title"><div><div class="report-kicker">WNMU-TV PBS report readiness</div><h1>${importReviewDates?'Import airing reconciliation':'Data Health / Preflight'}</h1><p>${importReviewDates?'Review airing discrepancies for the dates in this report. Previously confirmed decisions remain in force unless the source changes.':'Automated consistency checks across the Pledge Library, Scheduler history, imported pledge results, and report analytics.'}</p></div><div class="sheet-stamp">Generated ${escapeHtml(new Date().toLocaleDateString())}</div></header>
      <section class="preflight-banner ${passed ? 'pass' : 'review'}"><strong>${escapeHtml(headline)}</strong><span>${escapeHtml(bannerCopy)}</span></section>
      ${importReviewDates?'':`<section class="preflight-metrics">
        <div><span>Fundraisers</span><strong>${escapeHtml(count(metrics.fundraisers))}</strong></div>
        <div><span>Imported rows</span><strong>${escapeHtml(count(metrics.importedRows))}</strong></div>
        <div><span>Scheduled airings</span><strong>${escapeHtml(count(metrics.scheduledAirings))}</strong></div>
        <div><span>Library programs</span><strong>${escapeHtml(count(metrics.libraryPrograms))}</strong></div>
      </section>`}
      <div class="preflight-check-groups">${preflightGroupMarkup(health.checks||[],expanded)}</div>
      <footer class="sheet-footer">${importReviewDates?'This review covers airing reconciliation only. Full historical checks remain available in Data Health. Unresolved results must not be treated as confirmed zeroes.':'PASS means no blocking defects were found in fundraiser schedule coverage, Broadcast reconciliation, program duration coverage, imported program attribution, or duplicate fundraiser ranges. Warnings identify cleanup or verification work that does not currently invalidate the printed report math. Non-Specific Pledges are treated as a valid giving category, not an attribution error. Unmatched imported program rows remain in factual fundraiser totals but are excluded from historical start-time rankings.'}</footer>
    </article>`;
  }

  async function initPreflight() {
    document.title = 'WNMU Data Health / Preflight';
    $('#report-page-title').textContent = 'Data Health / Preflight';
    $('#report-page-subtitle').textContent = 'Report-readiness checks across the full pledge dataset';
    if (importReviewToken && !importReviewDates) {
      setStatus('Import review scope could not be loaded. Return to the import screen and retry, or open full Data Health.','warn');
      return;
    }
    preflightControls();
    if (importReviewDates) {
      $('#report-page-title').textContent='Import airing reconciliation';
      $('#report-page-subtitle').textContent='Current report dates only';
      document.querySelector('[data-standalone-navigation]')?.setAttribute('hidden','');
      const copy=document.querySelector('.historical-control-copy');
      if(copy)copy.textContent='Current report dates';
    }
    renderPreflightReport();
    bindPreflightProgramEditor();
  }

  function weatherEndpointOrder(endDate = '') {
    const end = A.parseDate(endDate);
    const ageDays = end ? (Date.now() - end.getTime()) / 86400000 : 9999;
    const forecast = 'https://api.open-meteo.com/v1/forecast';
    const archive = 'https://archive-api.open-meteo.com/v1/archive';
    return ageDays >= -16 && ageDays <= 92 ? [forecast, archive] : [archive, forecast];
  }

  async function fetchStationWeather(location, startDate, endDate) {
    let lastError = null;
    for (const endpoint of weatherEndpointOrder(endDate)) {
      try {
        const params = new URLSearchParams({
          latitude: String(location.latitude),
          longitude: String(location.longitude),
          start_date: startDate,
          end_date: endDate,
          hourly: 'temperature_2m,precipitation',
          temperature_unit: 'fahrenheit',
          precipitation_unit: 'inch',
          timezone: 'America/Detroit'
        });
        const response = await fetch(`${endpoint}?${params.toString()}`);
        if (!response.ok) throw new Error(`${location.name} weather ${response.status}`);
        const data = await response.json();
        if (!Array.isArray(data?.hourly?.time)) throw new Error(`${location.name} weather response had no hourly data`);
        return data.hourly;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error(`${location.name} weather unavailable`);
  }

  function summarizeStationForDays(hourly, days) {
    const output = new Map();
    days.forEach((day) => {
      const windowInfo = A.pledgeWeatherWindowForDate(day.dateKey, day);
      const temps = [];
      let precip = 0;
      (hourly.time || []).forEach((stamp, index) => {
        const raw = String(stamp || '');
        if (raw.slice(0, 10) !== day.dateKey) return;
        const hour = Number(raw.slice(11, 13));
        if (!Number.isFinite(hour) || hour < windowInfo.startHour || hour >= windowInfo.endHourExclusive) return;
        const temp = Number(hourly.temperature_2m?.[index]);
        const rain = Number(hourly.precipitation?.[index]);
        if (Number.isFinite(temp)) temps.push(temp);
        if (Number.isFinite(rain)) precip += rain;
      });
      output.set(day.dateKey, {
        avgTemp: temps.length ? temps.reduce((sum, value) => sum + value, 0) / temps.length : null,
        precip
      });
    });
    return output;
  }

  async function fetchWeatherForAnalysis(analysis) {
    const id = analysis.schedule?.id;
    if (!id || state.weatherLoadedSchedules.has(id)) return;
    const days = A.calendarDays(analysis);
    if (!days.length) {
      state.weatherLoadedSchedules.add(id);
      return;
    }
    const startDate = days[0].dateKey;
    const endDate = days[days.length - 1].dateKey;
    const settled = await Promise.allSettled(WEATHER_LOCATIONS.map(async (location) => ({
      location,
      hourly: await fetchStationWeather(location, startDate, endDate)
    })));
    const success = settled.filter((entry) => entry.status === 'fulfilled').map((entry) => entry.value);
    if (!success.length) return;
    const stationMaps = success.map((entry) => summarizeStationForDays(entry.hourly, days));
    days.forEach((day) => {
      const values = stationMaps.map((map) => map.get(day.dateKey)).filter(Boolean);
      const temps = values.map((item) => item.avgTemp).filter(Number.isFinite);
      const precips = values.map((item) => item.precip).filter(Number.isFinite);
      state.weatherByDate.set(day.dateKey, {
        avgTemp: temps.length ? temps.reduce((sum, value) => sum + value, 0) / temps.length : null,
        precip: precips.length ? precips.reduce((sum, value) => sum + value, 0) / precips.length : null
      });
    });
    state.weatherLoadedSchedules.add(id);
  }

  async function ensureWeatherForAnalyses(analyses) {
    const pending = analyses.filter((analysis) => !state.weatherLoadedSchedules.has(analysis.schedule?.id));
    if (!pending.length || state.loadingWeather) return;
    state.loadingWeather = true;
    try {
      await Promise.allSettled(pending.map(fetchWeatherForAnalysis));
    } finally {
      state.loadingWeather = false;
    }
  }

  async function init() {
    let checkingAccess = true;
    try {
      if (!A) {
        checkingAccess = false;
        throw new Error('One-sheet analysis module did not load.');
      }
      const allowed = await requireAdmin();
      if (!allowed) return;
      checkingAccess = false;
      $('#report-access-gate')?.classList.add('hidden');
      $('#report-app')?.classList.remove('hidden');
      await loadData();

      const mode = reportMode();
      if (mode === 'comparison') await initComparison();
      else if (mode === 'fundraiser') await initFundraiser();
      else if (mode === 'historical') await initHistorical();
      else if (mode === 'preflight') await initPreflight();
      else renderHub();
    } catch (error) {
      console.error(error);
      if (checkingAccess) {
        showAccessDenied(error?.message || 'Administrator access could not be verified.');
        return;
      }
      const message = error?.message || 'The report could not be generated.';
      $('#report-access-gate')?.classList.add('hidden');
      $('#report-app')?.classList.remove('hidden');
      setStatus(message, 'error');
      const output = $('#report-output');
      if (output) output.innerHTML = `<article class="one-sheet"><header class="sheet-title"><div><div class="report-kicker">Report error</div><h1>Report generation failed</h1><p>${escapeHtml(message)}</p></div></header><p class="data-quality-note">Your administrator session is still valid. This is a report-generation error, not an access failure.</p></article>`;
    }
  }

  document.addEventListener('DOMContentLoaded', () => { void init(); }, { once: true });
})();
