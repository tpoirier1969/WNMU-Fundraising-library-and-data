(() => {
  const App = window.PledgeLib;
  const { state, constants, utils, derive } = App;
  const filters = App.programFilters;
  const { els, setNotice } = App.dom;
  const DELETE_ACTIVE_SCHEDULE_OPTION = '__delete_active_schedule__';
  let scheduledDetailRerenderTimer = 0;
  const scheduleSaveQueues = new Map();
  const scheduleUndoStacks = new Map();
  const SCHEDULE_UNDO_LIMIT = 30;
  const SCHEDULE_STALE_DEFAULT_DAYS = 21;
  let scheduleUndoInProgress = false;

  function scheduleUndoKey(schedule = null) {
    return utils.normalizeText(schedule?.id || state.activeScheduleId || '') || '__schedule__';
  }

  function updateScheduleUndoButton() {
    if (!els.scheduleUndoButton) return;
    const schedule = getActiveSchedule();
    const stack = scheduleUndoStacks.get(scheduleUndoKey(schedule)) || [];
    els.scheduleUndoButton.disabled = !canScheduleEdit() || !schedule || !stack.length || scheduleUndoInProgress;
    els.scheduleUndoButton.title = stack.length
      ? `Undo ${stack[stack.length - 1]?.label || 'last scheduling change'} (Ctrl+Z)`
      : 'Nothing to undo';
  }

  function recordScheduleUndo(schedule, label = 'last scheduling change') {
    if (!schedule || scheduleUndoInProgress) return false;
    const key = scheduleUndoKey(schedule);
    const stack = scheduleUndoStacks.get(key) || [];
    stack.push({
      label: utils.normalizeText(label) || 'last scheduling change',
      snapshot: cloneScheduleForPersistence(schedule)
    });
    if (stack.length > SCHEDULE_UNDO_LIMIT) stack.splice(0, stack.length - SCHEDULE_UNDO_LIMIT);
    scheduleUndoStacks.set(key, stack);
    updateScheduleUndoButton();
    return true;
  }

  async function undoScheduleEdit() {
    if (!canScheduleEdit()) { setNotice('Sign in as admin to undo scheduling changes.', 'warn'); return false; }
    const current = getActiveSchedule();
    if (!current || scheduleUndoInProgress) return false;
    const key = scheduleUndoKey(current);
    const stack = scheduleUndoStacks.get(key) || [];
    const entry = stack.pop();
    if (!entry?.snapshot) {
      updateScheduleUndoButton();
      setNotice('Nothing to undo in this fundraiser.', 'warn');
      return false;
    }
    scheduleUndoStacks.set(key, stack);
    scheduleUndoInProgress = true;
    updateScheduleUndoButton();
    try {
      const restored = normalizeScheduleWindow(cloneScheduleForPersistence(entry.snapshot));
      const index = (state.schedules || []).findIndex((item) => utils.normalizeText(item?.id) === utils.normalizeText(restored?.id));
      if (index >= 0) state.schedules[index] = restored;
      else state.schedules.unshift(restored);
      state.activeScheduleId = restored.id;
      applyScheduleToView(restored);
      closeScheduleModal();
      await persistSchedules(restored);
      renderAll();
      setNotice(`Undid ${entry.label}. ${state.scheduleSyncMessage || ''}`.trim());
      return true;
    } catch (error) {
      stack.push(entry);
      scheduleUndoStacks.set(key, stack);
      setNotice(`Undo failed. ${error?.message || ''}`.trim(), 'bad');
      return false;
    } finally {
      scheduleUndoInProgress = false;
      updateScheduleUndoButton();
    }
  }

  let cachedProgramLookupRows = null;
  let cachedProgramLookup = null;
  let cachedScheduleLookup = { pledge: null, nonPledge: null };
  let cachedScheduleAdvisorEvidence = { key: '', rows: null, values: new Map() };
  let scheduleAdvisorPreload = null;
  let scheduleProgramSearchTimer = 0;
  let schedulesLoadedWithClient = false;
  const scheduleInlineScrollbar = {
    dragActive: false,
    dragStartY: 0,
    dragStartScrollTop: 0,
    raf: 0
  };
  const scheduleModalDrag = {
    active: false,
    pointerId: null,
    offsetX: 0,
    offsetY: 0
  };

  function getActiveSchedule() {
    return derive.scheduleById(state.activeScheduleId);
  }

  function formatScheduleDay(dateKey) {
    const date = new Date(`${dateKey}T00:00:00`);
    if (Number.isNaN(date.getTime())) return dateKey;
    return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }

  function schedulePledgeSeason(schedule = {}) {
    const raw = utils.normalizeText(schedule?.startDate || schedule?.start_date || '');
    const date = raw ? new Date(`${raw}T12:00:00`) : null;
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'Special';
    const month = date.getMonth() + 1;
    if (month === 2 || month === 3) return 'March';
    if (month === 5 || month === 6) return 'June';
    if (month === 8 || month === 9) return 'August';
    if (month === 11 || month === 12) return 'December';
    return 'Special';
  }

  function historicalSeasonWeekdayRate(schedule = {}, dateKey = '') {
    const targetDate = new Date(`${dateKey}T12:00:00`);
    if (Number.isNaN(targetDate.getTime())) return null;
    const targetWeekday = targetDate.getDay();
    const targetSeason = schedulePledgeSeason(schedule);
    const cutoff = utils.normalizeText(schedule?.startDate || '');
    const byDay = new Map();
    const fundraiserIds = new Set();

    (state.schedules || []).forEach((historical) => {
      if (!historical || historical.id === schedule.id) return;
      if (schedulePledgeSeason(historical) !== targetSeason) return;
      const historicalEnd = utils.normalizeText(historical.endDate || historical.end_date || '');
      if (cutoff && historicalEnd && historicalEnd >= cutoff) return;
      (historical.placements || []).forEach((placement) => {
        if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement) || isRegularSchedulePlacement(placement)) return;
        const historicalDateKey = utils.normalizeText(placement.dateKey || '');
        if (!historicalDateKey) return;
        const historicalDate = new Date(`${historicalDateKey}T12:00:00`);
        if (Number.isNaN(historicalDate.getTime()) || historicalDate.getDay() !== targetWeekday) return;
        // importedFromReport also covers authoritative report-day zero results where
        // a scheduled title was omitted from an otherwise populated Allegiance day.
        const importedKnown = Boolean(placement?.importedFromReport) && !isLegacyInferredReportZero(placement);
        const manualKnown = placementHasManualResult(placement);
        if (!(importedKnown || manualKnown)) return;
        const minutes = scheduleAdvisorRuntime(placement,scheduleProgramRowForPlacement(placement))?.minutes;
        if (!(minutes > 0)) return;
        const dollars = importedKnown
          ? Number(placement.importedBroadcastDollars || 0)
          : placementManualResultDollars(placement);
        if (!Number.isFinite(dollars)) return;
        const key = `${historical.id}|${historicalDateKey}`;
        const day = byDay.get(key) || { dollars: 0, minutes: 0, scheduleId: historical.id };
        day.dollars += dollars;
        day.minutes += minutes;
        byDay.set(key, day);
        fundraiserIds.add(historical.id);
      });
    });

    const rates = [...byDay.values()]
      .filter((day) => day.minutes > 0)
      .map((day) => (day.dollars * 60) / day.minutes)
      .filter(Number.isFinite);
    if (!rates.length) return null;
    const averageRate = rates.reduce((sum, value) => sum + value, 0) / rates.length;
    return {
      season: targetSeason,
      weekday: targetDate.toLocaleDateString(undefined, { weekday: 'long' }),
      averageRate,
      daySamples: rates.length,
      fundraiserSamples: fundraiserIds.size
    };
  }


  function scheduleAdvisorKnownDollars(placement = {}) {
    const importedKnown = Boolean(placement?.importedFromReport) && !isLegacyInferredReportZero(placement);
    const manualKnown = placementHasManualResult(placement);
    if (!(importedKnown || manualKnown)) return null;
    const dollars = importedKnown
      ? Number(placement?.importedBroadcastDollars || 0)
      : placementManualResultDollars(placement);
    return Number.isFinite(dollars) ? dollars : null;
  }

  function scheduleAdvisorDayOffset(schedule = {}, dateKey = '') {
    const start = new Date(`${utils.normalizeText(schedule?.startDate || '')}T12:00:00`);
    const date = new Date(`${utils.normalizeText(dateKey || '')}T12:00:00`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(date.getTime())) return null;
    return Math.round((date.getTime() - start.getTime()) / 86400000);
  }

  function scheduleAdvisorOccurrenceLabel(schedule = {}, dateKey = '') {
    const target = new Date(`${dateKey}T12:00:00`);
    if (Number.isNaN(target.getTime())) return utils.formatDate(dateKey, dateKey);
    const weekday = target.toLocaleDateString(undefined, { weekday: 'long' });
    const dates = schedule?.startDate && dateKey && schedule.startDate <= dateKey
      ? utils.datesBetween(schedule.startDate, dateKey)
      : [dateKey];
    const occurrence = Math.max(1, dates.filter((value) => {
      const date = new Date(`${value}T12:00:00`);
      return !Number.isNaN(date.getTime()) && date.getDay() === target.getDay();
    }).length);
    const ordinal = ['First', 'Second', 'Third', 'Fourth', 'Fifth'][occurrence - 1] || `#${occurrence}`;
    return `${ordinal} ${weekday}`;
  }

  function scheduleAdvisorDaypart(value) {
    if (value == null || value === '' || !Number.isFinite(Number(value))) return '';
    const m = Number(value);
    if (m < 0 || m >= 1440) return '';
    return m >= 420 && m < 720 ? 'morning' : m >= 720 && m < 1020 ? 'afternoon' : m >= 1020 && m < 1200 ? 'early-evening' : m >= 1200 && m < 1350 ? 'prime' : 'overnight';
  }

  function scheduleAdvisorRuntime(placement = {}, row = null) {
    const minutes = Number(placement.lengthMinutes);
    if (!(minutes > 0) || !Number.isFinite(minutes)) return null;
    const title = String(row ? derive.title(row) : placement.programTitle || '');
    if (placement.importedFromReport && minutes < 30 && /downton abbey on masterpiece\s+s\.?\s*\d/i.test(title)) return { minutes: 90, estimated: true };
    const known = row ? Number(derive.runtimeMinutes(row) || 0) : 0;
    if (minutes < 30 && !(known > 0 && known <= 30 && Math.abs(known - minutes) <= 5)) return null;
    if (placement.importedFromReport && known >= 45 && minutes < known * 0.5) return null;
    return { minutes, estimated: false };
  }

  function scheduleAdvisorComparable(historical, placement, schedule, slot) {
    const d = new Date(String(placement.dateKey || '') + 'T12:00:00');
    const t = new Date(String(slot.dateKey || '') + 'T12:00:00');
    const part = scheduleAdvisorDaypart(slot.minutes);
    return Boolean(part && schedulePledgeSeason(historical) === schedulePledgeSeason(schedule) && !Number.isNaN(d.getTime()) && !Number.isNaN(t.getTime()) && d.getDay() === t.getDay() && scheduleAdvisorDaypart(placement.startMinutes) === part);
  }

  const scheduleAdvisorPeerCache = { rows: [], loadedAt: 0, pending: null, error: false, matchKey: '', matches: [] };
  function ensureScheduleAdvisorPeers() {
    if (!state.client || scheduleAdvisorPeerCache.pending || (scheduleAdvisorPeerCache.loadedAt && Date.now() - scheduleAdvisorPeerCache.loadedAt < (scheduleAdvisorPeerCache.error ? 60000 : 300000))) return;
    scheduleAdvisorPeerCache.pending = (async () => {
      try {
        const rows = [];
        const cols = 'id,source_id,evidence_scope,season,observation_date,program_title_raw,matched_program_id,topic_primary,day_of_week,start_time_minutes,end_time_minutes,daypart,assessment_raw,assessment_signal,station_rating,actual_dollars,goal_dollars,summary,station_code,station_name,context_flags';
        for (let from = 0; ; from += 500) {
          const { data, error } = await state.client.from('pledge_peer_evidence_observations').select(cols).order('id').range(from, from + 499);
          if (error) throw error;
          rows.push(...(data || []));
          if ((data || []).length < 500) break;
        }
        let sources = [];
        try {
          const result = await state.client.from('pledge_peer_evidence_sources').select('id,source_subject,source_date').limit(1000);
          if (!result.error) sources = result.data || [];
        } catch (_) {}
        const byId = new Map(sources.map(row => [String(row.id), row]));
        scheduleAdvisorPeerCache.rows = rows.map(row => ({ ...row, source: byId.get(String(row.source_id)) || null }));
        scheduleAdvisorPeerCache.error = false;
      } catch (error) {
        console.warn('Scheduler peer evidence unavailable.', error);
        scheduleAdvisorPeerCache.error = true;
      } finally {
        scheduleAdvisorPeerCache.loadedAt = Date.now();
        scheduleAdvisorPeerCache.pending = null;
        if (els.scheduleProgramModal && !els.scheduleProgramModal.classList.contains('hidden') && state.selectedScheduleSlot) renderProgramPicker({ evidenceOnly: true });
      }
    })();
  }

  function scheduleAdvisorPeerMatches(schedule, slot, rows = scheduleAdvisorPeerCache.rows, exploratory = false) {
    const cacheable = rows === scheduleAdvisorPeerCache.rows;
    const matchKey = [scheduleAdvisorPeerCache.loadedAt, schedulePledgeSeason(schedule), slot.dateKey, slot.minutes].join('|');
    const keyField=exploratory?'relatedMatchKey':'matchKey', rowsField=exploratory?'relatedMatches':'matches';
    if (cacheable && scheduleAdvisorPeerCache[keyField] === matchKey) return scheduleAdvisorPeerCache[rowsField];
    const part = scheduleAdvisorDaypart(slot.minutes);
    const date = new Date(String(slot.dateKey || '') + 'T12:00:00');
    const weekday = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][date.getDay()];
    const season = schedulePledgeSeason(schedule);
    if (!part || !weekday) return [];
    const accepted = [], seen = new Set();
    for (const row of rows) {
      const reportSeason = String(row.season || '').trim().toLowerCase();
      const reportDay = String(row.day_of_week || '').trim().toLowerCase();
      const sameSeason = reportSeason === season.toLowerCase(), sameDay = reportDay === weekday;
      if (row.context_flags?.planned || row.context_flags?.future_plan || row.context_flags?.forecast) continue;
      if (!exploratory && (!sameSeason || !sameDay)) continue;
      if (exploratory && (!reportDay || !reportSeason || (sameSeason && sameDay))) continue;
      if (row.source?.source_date && row.source.source_date >= slot.dateKey) continue;
      if (row.observation_date) {
        if (row.observation_date >= slot.dateKey) continue;
        const event = new Date(String(row.observation_date) + 'T12:00:00');
        if (Number.isNaN(event.getTime()) || ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][event.getDay()] !== reportDay || schedulePledgeSeason({startDate:row.observation_date}).toLowerCase() !== reportSeason) continue;
      }
      const label = String(row.daypart || '').toLowerCase().trim().replace(/\s+/g,'-');
      const normalized = ['prime-time','primetime'].includes(label) ? 'prime' : label;
      const start = row.start_time_minutes == null ? null : Number(row.start_time_minutes);
      const end = row.end_time_minutes == null ? null : Number(row.end_time_minutes);
      if (!(normalized === part || (start !== null && scheduleAdvisorDaypart(start) === part) || (start !== null && end !== null && start <= Number(slot.minutes) && Number(slot.minutes) < end))) continue;
      const signal = row.assessment_signal == null ? null : Number(row.assessment_signal);
      const assessment = String(row.assessment_raw || row.summary || '');
      const metGoal = Number(row.goal_dollars) > 0 && row.actual_dollars != null && Number(row.actual_dollars) >= Number(row.goal_dollars);
      if (!(signal > 0 || (signal === 0 && (metGoal || /\bmet (?:its |the |their |a )?(?:\$[\d,]+ )?goal\b/i.test(assessment))))) continue;
      const topic = utils.normalizeText(row.topic_primary);
      if (!topic || !(row.station_name || row.station_code)) continue;
      const key = [row.station_code || row.station_name,row.observation_date || row.source?.source_date || row.source_id,utils.normalizeLookupKey(row.program_title_raw || topic)].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const weekend = d => d==='saturday'||d==='sunday';
      const proximity = (sameSeason ? 4 : 0) + (sameDay ? 3 : weekend(reportDay)===weekend(weekday) ? 2 : 0);
      accepted.push({...row,topic,signal,proximity});
    }
    if (cacheable) { scheduleAdvisorPeerCache[keyField] = matchKey; scheduleAdvisorPeerCache[rowsField] = accepted; }
    return accepted;
  }

  function scheduleAdvisorPeerLabel(row) {
    const source = row.source?.source_subject || ('Source #' + row.source_id);
    const date = row.observation_date || row.source?.source_date || '';
    return [row.station_name || row.station_code,row.program_title_raw || row.topic,row.assessment_raw || row.summary || 'Positive performance',source + (date ? ' (' + date + ')' : '')].join(' · ');
  }

  function scheduleAdvisorPeerContext(peer) {
    const season = utils.normalizeText(peer.season || '');
    const day = utils.normalizeText(peer.day_of_week || '');
    const part = utils.normalizeText(peer.daypart || '');
    const start = peer.start_time_minutes == null ? null : Number(peer.start_time_minutes);
    const end = peer.end_time_minutes == null ? null : Number(peer.end_time_minutes);
    const time = start !== null && Number.isFinite(start) ? utils.minutesToLabel(start) + (end !== null && Number.isFinite(end) && end > start ? '–' + utils.minutesToLabel(end) : '') : '';
    return [season.slice(0,3),day.slice(0,3),time || part].filter(Boolean).join(' ');
  }

  function scheduleAdvisorPeerExcerpt(peer) {
    const raw = String(peer.assessment_raw || peer.summary || 'Positive performance').replace(/\s+/g,' ').trim();
    if (raw.length <= 82) return raw;
    const limit = 82;
    const shortened = raw.slice(0,limit+1).replace(/\s+\S*$/,'').trim();
    return (shortened || raw.slice(0,limit)) + ' …';
  }

  function scheduleAdvisorPeerPreviewHtml(peers) {
    if (!peers?.length) return '';
    // Prefer different station/context combinations before a second entry from
    // the same station; keep all observations, not just previews, in the report.
    const seen = new Set(), preferred = [], rest = [];
    for (const peer of peers) {
      const key = [peer.station_code || peer.station_name,peer.season,peer.day_of_week,peer.daypart].join('|');
      if (seen.has(key)) rest.push(peer);
      else { seen.add(key); preferred.push(peer); }
    }
    const preview = [...preferred,...rest].slice(0,2).map(peer=>{
      const heading = [peer.station_name || peer.station_code,scheduleAdvisorPeerContext(peer)].filter(Boolean).join(' · ');
      return '<span class="schedule-advisor-peer-preview"><b>'+utils.escapeHtml(heading)+'</b><span>'+utils.escapeHtml(scheduleAdvisorPeerExcerpt(peer))+'</span></span>';
    }).join('');
    return '<span class="schedule-advisor-peer-previews"><span class="schedule-advisor-peer-label">Other stations</span>'+preview+'</span>';
  }

  function scheduleAdvisorPeerReportsHtml(peers, topic) {
    if (!peers?.length) return '';
    return '<details class="schedule-advisor-peer-reports" data-advisor-report-topic="'+utils.escapeHtml(topic)+'"><summary>View reports ('+peers.length+')</summary><div>'+peers.map(peer=>'<p>'+utils.escapeHtml([peer.season,peer.day_of_week,peer.daypart,scheduleAdvisorPeerContext(peer),scheduleAdvisorPeerLabel(peer)].filter(Boolean).join(' · '))+'</p>').join('')+'</div></details>';
  }

  function scheduleAdvisorTopicCard(topic,active,detail,local,peers) {
    return '<div class="schedule-advisor-card '+(active===utils.normalizeLookupKey(topic)?'active':'')+'"><button type="button" class="schedule-advisor-topic" data-schedule-advisor-topic="'+utils.escapeHtml(topic)+'"><strong>'+utils.escapeHtml(topic)+'</strong><span>'+utils.escapeHtml(detail)+'</span>'+local+scheduleAdvisorPeerPreviewHtml(peers)+'</button>'+scheduleAdvisorPeerReportsHtml(peers,topic)+'</div>';
  }

  function scheduleAdvisorHistoricalSchedules(targetSchedule = {}) {
    const cutoff = utils.normalizeText(targetSchedule?.startDate || '');
    return (state.schedules || []).filter((schedule) => {
      if (!schedule || schedule.id === targetSchedule.id) return false;
      const historicalEnd = utils.normalizeText(schedule.endDate || schedule.end_date || '');
      return Boolean(cutoff && historicalEnd && historicalEnd < cutoff);
    });
  }

  function scheduleAdvisorSeasonBaselineRate(schedule = {}) {
    const season = schedulePledgeSeason(schedule);
    const byDay = new Map();
    scheduleAdvisorHistoricalSchedules(schedule)
      .filter((historical) => schedulePledgeSeason(historical) === season)
      .forEach((historical) => {
        (historical.placements || []).forEach((placement) => {
          if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement) || isRegularSchedulePlacement(placement)) return;
          const dollars = scheduleAdvisorKnownDollars(placement);
          const minutes = scheduleAdvisorRuntime(placement,scheduleProgramRowForPlacement(placement))?.minutes;
          const dateKey = utils.normalizeText(placement?.dateKey || '');
          if (dollars === null || !(minutes > 0) || !dateKey) return;
          const key = `${historical.id}|${dateKey}`;
          const day = byDay.get(key) || { dollars: 0, minutes: 0 };
          day.dollars += dollars;
          day.minutes += minutes;
          byDay.set(key, day);
        });
      });
    const rates = [...byDay.values()]
      .filter((day) => day.minutes > 0)
      .map((day) => (day.dollars * 60) / day.minutes)
      .filter(Number.isFinite);
    return rates.length ? rates.reduce((sum, value) => sum + value, 0) / rates.length : 0;
  }

  function scheduleAdvisorDayStrength(schedule = {}, slot = {}) {
    const day = historicalSeasonWeekdayRate(schedule, slot?.dateKey || '');
    const baseline = scheduleAdvisorSeasonBaselineRate(schedule);
    if (!day) return { label: 'Limited history', tone: 'limited', detail: 'No matching completed season/day history yet.', day: null, baseline };
    const ratio = baseline > 0 ? day.averageRate / baseline : 1;
    let label = 'Typical historical day';
    let tone = 'typical';
    if (ratio >= 1.18) { label = 'Strong historical day'; tone = 'strong'; }
    else if (ratio >= 1.03) { label = 'Moderately good historical day'; tone = 'good'; }
    else if (ratio < 0.82) { label = 'Historically softer day'; tone = 'soft'; }
    else if (ratio < 0.95) { label = 'Slightly softer historical day'; tone = 'soft'; }
    return {
      label,
      tone,
      detail: `${utils.formatMoney(day.averageRate)}/broadcast hr · ${day.daySamples} matching day${day.daySamples === 1 ? '' : 's'}`,
      day,
      baseline
    };
  }

  function scheduleAdvisorEvidenceKey(schedule = {}) {
    const scheduleBits = (state.schedules || []).map((item) => {
      let resultHash = 0;
      (item?.placements || []).forEach((placement) => {
        const dollars = scheduleAdvisorKnownDollars(placement);
        resultHash += Math.round((Number(dollars) || 0) * 100);
        resultHash += Number(placement?.startMinutes || 0);
        resultHash += Number(placement?.lengthMinutes || 0);
      });
      return `${item?.id || ''}:${item?.startDate || ''}:${item?.endDate || ''}:${item?.placements?.length || 0}:${resultHash}:${(item?.placements || []).filter(Boolean).map(p=>[p.id,p.programId,p.programTitle,p.dateKey,p.startMinutes,p.lengthMinutes,p.sourceAiringHash,p.isNonPledge,p.importedFromReport,p.manualResultRecorded,canonicalScheduleBreakMode(p),isPlaceholderPlacement(p),isRegularSchedulePlacement(p),scheduleAdvisorKnownDollars(p)].join('~')).join(';')}`;
    }).join('|');
    return `${schedule?.id || ''}|${schedule?.startDate || ''}|${schedule?.endDate || ''}|${scheduleBits}`;
  }

  function buildScheduleAdvisorEvidence(schedule = {}, slot = {}) {
    const programStats = new Map(), currentUses = new Map(), topicGroups = new Map(), explorationGroups = new Map(), seen = new Set();
    const template = () => ({dollars:0,minutes:0,samples:0,estimates:0,excluded:0,comparableDollars:0,comparableMinutes:0,comparableSamples:0,comparableEstimates:0,drives:new Set(),dates:new Set(),comparableDates:new Set(),comparableModes:new Set()});
    function accumulate(stats,historical,placement,dollars,runtime,comparable) {
      if (placement.dateKey) stats.dates.add(placement.dateKey);
      if (!runtime) { stats.excluded++; return; }
      stats.dollars += dollars; stats.minutes += runtime.minutes; stats.samples++;
      if (runtime.estimated) stats.estimates++;
      if (comparable) {
        stats.comparableDollars += dollars; stats.comparableMinutes += runtime.minutes; stats.comparableSamples++;
        if (runtime.estimated) stats.comparableEstimates++;
        stats.drives.add(historical.id || historical.startDate);
        if (placement.dateKey) stats.comparableDates.add(placement.dateKey);
        stats.comparableModes.add(breakModeLabel(canonicalScheduleBreakMode(placement)) || 'Unclassified');
      }
    }
    scheduleAdvisorHistoricalSchedules(schedule).forEach(historical => {
      (historical.placements || []).forEach(placement => {
        if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement) || isRegularSchedulePlacement(placement)) return;
        const dollars = scheduleAdvisorKnownDollars(placement);
        if (dollars === null || dollars < 0) return;
        const row = scheduleProgramRowForPlacement(placement);
        if (!row) return;
        const key = scheduleAdvisorProgramKey(row);
        const identity = placement.sourceAiringHash ? 'hash:' + placement.sourceAiringHash : [historical.id,placement.id || key + '|' + placement.dateKey + '|' + placement.startMinutes].join('|');
        if (seen.has(identity)) return;
        seen.add(identity);
        const runtime = scheduleAdvisorRuntime(placement,row);
        const comparable = scheduleAdvisorComparable(historical,placement,schedule,slot);
        if (key) {
          const stats = programStats.get(key) || template();
          accumulate(stats,historical,placement,dollars,runtime,comparable);
          programStats.set(key,stats);
        }
        const topic = utils.normalizeText(derive.topicPrimary(row));
        if (!topic) return;
        const topicKey = utils.normalizeLookupKey(topic);
        const group = topicGroups.get(topicKey) || {topic,...template()};
        accumulate(group,historical,placement,dollars,runtime,comparable);
        topicGroups.set(topicKey,group);
        if (!comparable && runtime && scheduleAdvisorDaypart(placement.startMinutes) && scheduleAdvisorDaypart(placement.startMinutes) === scheduleAdvisorDaypart(slot.minutes)) {
          const airDate = new Date(String(placement.dateKey||'')+'T12:00:00'), targetDate = new Date(String(slot.dateKey||'')+'T12:00:00');
          if (!Number.isNaN(airDate.getTime()) && !Number.isNaN(targetDate.getTime())) {
            const airDay = airDate.getDay(), targetDay = targetDate.getDay(), weekend = d=>d===0||d===6;
            const airSeason = schedulePledgeSeason(historical), sameSeason = airSeason===schedulePledgeSeason(schedule);
            const proximity = (sameSeason?4:0)+(airDay===targetDay?3:weekend(airDay)===weekend(targetDay)?2:0);
            const options = explorationGroups.get(topicKey)||new Map();
            const option = options.get(proximity)||{topic,proximity,dollars:0,minutes:0,count:0,drives:new Set(),contexts:new Set(),estimates:0};
            option.dollars+=dollars; option.minutes+=runtime.minutes; option.count++; option.drives.add(historical.id||historical.startDate);
            option.contexts.add(airSeason+' '+['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][airDay]);
            if (runtime.estimated) option.estimates++;
            options.set(proximity,option); explorationGroups.set(topicKey,options);
          }
        }
      });
    });
    (schedule.placements || []).forEach(placement => {
      if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement) || isRegularSchedulePlacement(placement)) return;
      const row = scheduleProgramRowForPlacement(placement);
      if (!row) return;
      const key = scheduleAdvisorProgramKey(row);
      if (key) currentUses.set(key,(currentUses.get(key)||0)+1);
    });
    return {programStats,currentUses,topicGroups,explorationGroups};
  }

  function scheduleAdvisorEvidenceContext(slot) {
    const day = new Date(String(slot.dateKey || '')+'T12:00:00').getDay();
    return day+'|'+scheduleAdvisorDaypart(slot.minutes);
  }

  function scheduleAdvisorEvidenceCache(schedule) {
    const key = scheduleAdvisorEvidenceKey(schedule);
    if (cachedScheduleAdvisorEvidence.key !== key || cachedScheduleAdvisorEvidence.rows !== state.rawRows) {
      cachedScheduleAdvisorEvidence = {key, rows:state.rawRows, values:new Map()};
    }
    return cachedScheduleAdvisorEvidence;
  }

  function scheduleAdvisorEvidence(schedule = {}, slot = {}) {
    const cache = scheduleAdvisorEvidenceCache(schedule);
    const context = scheduleAdvisorEvidenceContext(slot);
    if (!cache.values.has(context)) cache.values.set(context,buildScheduleAdvisorEvidence(schedule,slot));
    return cache.values.get(context);
  }

  function queueScheduleAdvisorPreload(schedule) {
    if (!schedule?.id || !state.schedulingReady || !state.rawRows?.length) return;
    // Only warm the active fundraiser. The evidence is shared by weekday/daypart,
    // so no need to calculate hundreds of individual half-hour slots.
    const cache = scheduleAdvisorEvidenceCache(schedule);
    if (scheduleAdvisorPreload?.cache === cache) return;
    const tasks = [], seen = new Set();
    for (const dateKey of visibleDateKeys(schedule).slice(0,7)) {
      for (const minutes of [540,840,1080,1260,1380]) {
        const slot = {dateKey,minutes};
        const key = scheduleAdvisorEvidenceContext(slot);
        if (seen.has(key) || cache.values.has(key)) continue;
        seen.add(key); tasks.push({slot,key});
      }
    }
    const job = {cache, scheduleRows:state.schedules, placements:schedule.placements};
    scheduleAdvisorPreload = job;
    const idle = fn => typeof window.requestIdleCallback==='function'
      ? window.requestIdleCallback(fn,{timeout:750})
      : window.setTimeout(fn,60);
    function next() {
      if (scheduleAdvisorPreload !== job || cachedScheduleAdvisorEvidence !== cache || cache.rows !== state.rawRows || job.scheduleRows !== state.schedules || getActiveSchedule()?.id !== schedule.id || getActiveSchedule()?.placements !== job.placements || state.activeWorkspace !== 'scheduling') {
        if (scheduleAdvisorPreload === job) scheduleAdvisorPreload = null;
        return;
      }
      const task = tasks.shift();
      if (!task) { if (scheduleAdvisorPreload === job) scheduleAdvisorPreload = null; return; }
      try {
        if (!cache.values.has(task.key)) cache.values.set(task.key,buildScheduleAdvisorEvidence(schedule,task.slot));
      } catch (error) { console.warn('Scheduler recommendation preload skipped a slot.',error); }
      if (tasks.length) idle(next);
      else if (scheduleAdvisorPreload === job) scheduleAdvisorPreload = null;
    }
    if (tasks.length) idle(next);
    else scheduleAdvisorPreload = null;
  }

  function scheduleAdvisorTopicStats(schedule = {}, slot = {}, evidence = null) {
    const groups = evidence?.topicGroups || scheduleAdvisorEvidence(schedule,slot).topicGroups;
    const peersByTopic = new Map();
    for (const peer of scheduleAdvisorPeerMatches(schedule,slot)) {
      const key = utils.normalizeLookupKey(peer.topic);
      if (!peersByTopic.has(key)) peersByTopic.set(key,[]);
      peersByTopic.get(key).push(peer);
    }
    const available = new Map(scheduleLookupEntries(false).filter(e => e.topicKey && rightsCheckForDate(e.row,slot.dateKey).ok).map(e => [e.topicKey,e.topic]));
    const results = [];
    for (const [key,topic] of available) {
      const g = groups.get(key), peers = peersByTopic.get(key)||[], count = g?.comparableSamples||0, drives = g?.drives?.size||0;
      const averageRate = g?.comparableMinutes > 0 ? g.comparableDollars*60/g.comparableMinutes : null;
      if (count >= 2 && drives >= 2 && averageRate > 0) results.push({topic,kind:'local',averageRate,count,drives,estimates:g.comparableEstimates,peers});
      else if (peers.length) results.push({topic,kind:'peer',averageRate,count,drives,peers});
    }
    return results.sort((a,b) => (a.kind===b.kind?0:a.kind==='local'?-1:1) || (a.kind==='local'?b.averageRate-a.averageRate || b.count-a.count:Math.max(...b.peers.map(p=>p.signal||0))-Math.max(...a.peers.map(p=>p.signal||0))) || utils.compareText(a.topic,b.topic));
  }

  // Same-daypart experiments are explicitly separate from comparable-slot recommendations.
  function scheduleAdvisorExploration(schedule,slot,evidence,strictTopics) {
    const excluded = new Set(strictTopics.map(t=>utils.normalizeLookupKey(t.topic)));
    const available = new Map(scheduleLookupEntries(false).filter(e=>e.topicKey && rightsCheckForDate(e.row,slot.dateKey).ok).map(e=>[e.topicKey,e.topic]));
    const peersByTopic = new Map();
    for (const peer of scheduleAdvisorPeerMatches(schedule,slot,scheduleAdvisorPeerCache.rows,true)) {
      const key=utils.normalizeLookupKey(peer.topic);
      if (!peersByTopic.has(key)) peersByTopic.set(key,[]);
      peersByTopic.get(key).push(peer);
    }
    const results=[];
    for (const [key,topic] of available) {
      if (excluded.has(key)) continue;
      const peers=(peersByTopic.get(key)||[]).sort((a,b)=>b.proximity-a.proximity || (b.signal||0)-(a.signal||0));
      const local=[...(evidence?.explorationGroups?.get(key)?.values()||[])].filter(g=>g.dollars>0&&g.minutes>0).sort((a,b)=>b.proximity-a.proximity||b.count-a.count)[0];
      const attempted=evidence?.topicGroups?.get(key)?.comparableSamples||0;
      if (peers.length || local) results.push({topic,kind:'explore',peers,local,attempted,proximity:Math.max(peers[0]?.proximity??-1,local?.proximity??-1)});
    }
    return results.sort((a,b)=>b.proximity-a.proximity||Number(Boolean(b.peers.length))-Number(Boolean(a.peers.length))||utils.compareText(a.topic,b.topic));
  }

  function scheduleAdvisorExplorationHtml(schedule,slot,evidence,topics,active) {
    const options=scheduleAdvisorExploration(schedule,slot,evidence,topics);
    if (!options.length) return '';
    return '<div class="schedule-advisor-exploration"><strong>Worth testing — related daypart evidence</strong><div class="schedule-advisor-copy">Different season or weekday. These are experiments, not proven slot performers or projected income.</div><div class="schedule-advisor-topics">'+options.map(option=>{
      const detail=option.attempted?'Limited comparable WNMU history':'No comparable WNMU results';
      const local=option.local?'<span class="schedule-advisor-peer-source">'+utils.escapeHtml('Other timeslots: '+[...option.local.contexts].join(', ')+' · '+utils.formatMoney(option.local.dollars*60/option.local.minutes)+'/hr · '+option.local.count+' airings'+(option.local.estimates?' · estimated runtime':''))+'</span>':'';
      return scheduleAdvisorTopicCard(option.topic,active,detail,local,option.peers);
    }).join('')+'</div></div>';
  }

  function scheduleAdvisorProgramKey(row = {}) {
    const direct = scheduleRowLookupId(row);
    if (direct) return `id:${direct}`;
    const identity = utils.nolaIdentityKey(derive.nola(row), derive.title(row));
    return identity ? `identity:${identity}` : `title:${utils.normalizeLookupKey(derive.title(row))}`;
  }

  function scheduleAdvisorPlacementMatchesRow(placement = {}, row = {}) {
    const placementId = String(placement?.programId || '').trim();
    const rowId = String(scheduleRowLookupId(row) || derive.programId(row) || '').trim();
    if (placementId && rowId && placementId === rowId) return true;
    const rowIdentity = utils.nolaIdentityKey(derive.nola(row), derive.title(row));
    const placementRow = scheduleProgramRowForPlacement(placement);
    if (placementRow && rowIdentity && utils.nolaIdentityKey(derive.nola(placementRow), derive.title(placementRow)) === rowIdentity) return true;
    return utils.normalizeLookupKey(placement?.programTitle || '') === utils.normalizeLookupKey(derive.title(row));
  }

  function scheduleAdvisorCurrentFundraiserUses(row = {}, schedule = getActiveSchedule(), evidence = null) {
    const key = scheduleAdvisorProgramKey(row);
    if (key && evidence?.currentUses) return Number(evidence.currentUses.get(key) || 0);
    return (schedule?.placements || []).filter((placement) => {
      if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement) || isRegularSchedulePlacement(placement)) return false;
      return scheduleAdvisorPlacementMatchesRow(placement, row);
    }).length;
  }

  function scheduleAdvisorProgramFit(row = {}, schedule = {}, slot = {}, evidence = null) {
    const index = evidence || scheduleAdvisorEvidence(schedule,slot);
    const stats = index.programStats.get(scheduleAdvisorProgramKey(row));
    const baseRate = stats?.minutes > 0 ? stats.dollars*60/stats.minutes : null;
    const contextualRate = stats?.comparableMinutes > 0 ? stats.comparableDollars*60/stats.comparableMinutes : null;
    const contextSamples = stats?.comparableSamples||0, currentUses = scheduleAdvisorCurrentFundraiserUses(row,schedule,index);
    const id = scheduleRowLookupId(row), title = utils.normalizeLookupKey(derive.title(row)), topic = utils.normalizeLookupKey(derive.topicPrimary(row));
    const peers = scheduleAdvisorPeerMatches(schedule,slot).filter(p=>utils.normalizeLookupKey(p.topic)===topic);
    const relatedPeers = scheduleAdvisorPeerMatches(schedule,slot,scheduleAdvisorPeerCache.rows,true).filter(p=>utils.normalizeLookupKey(p.topic)===topic);
    const titlePeers = peers.filter(p=>(p.matched_program_id!=null && String(p.matched_program_id)===id)||(p.program_title_raw && utils.normalizeLookupKey(p.program_title_raw)===title));
    const relatedTitlePeers=relatedPeers.filter(p=>(p.matched_program_id!=null && String(p.matched_program_id)===id)||(p.program_title_raw && utils.normalizeLookupKey(p.program_title_raw)===title));
    const evidenceTier = contextSamples>=2 && stats.drives.size>=2 ? 5 : contextSamples ? 4 : titlePeers.length ? 3 : relatedTitlePeers.length ? 2 : baseRate!==null ? 1 : 0;
    const rawScore = Math.max(0,contextualRate??baseRate??0)*Math.max(.55,1-currentUses*.16);
    return {evidenceTier,rawScore,baseRate,contextualRate,contextSamples,currentUses,samples:stats?.samples||0,estimates:stats?.estimates||0,excluded:stats?.excluded||0,dates:[...(stats?.dates||[])],comparableDates:[...(stats?.comparableDates||[])],comparableModes:[...(stats?.comparableModes||[])],titlePeers,relatedTitlePeers,topicPeers:peers.filter(p=>!titlePeers.includes(p)),drives:stats?.drives?.size||0};
  }

  function scheduleAdvisorProgramPerformanceHtml(fit,row,section = 'summary') {
    if (!fit) return '';
    const rate = value => value===null?'Not available':utils.formatMoney(value)+'/hr';
    const historical = fit.samples ? rate(fit.baseRate)+' · '+fit.samples+' airings' : fit.excluded||scheduleEntryHasAired(row)?'No usable timed results':state.scheduleAiringHistoryLoaded && state.scheduleImportedAiringsLoadedAt && !airDatesForScheduleRow(row).length?'No known historical airings':'No usable timed results / history incomplete';
    const context = fit.contextSamples ? rate(fit.contextualRate)+' · '+fit.contextSamples+' comparable airing(s), '+fit.drives+' fundraiser(s)'+(fit.contextSamples<2 || fit.drives<2?' · limited evidence':'') : 'No comparable WNMU results';
    if (section === 'summary') return '<div class="schedule-program-performance"><span><strong>WNMU historical average:</strong> '+utils.escapeHtml(historical)+'</span><span><strong>Comparable slot:</strong> '+utils.escapeHtml(context)+'</span></div>';
    const caveats = [fit.estimates?fit.estimates+' estimated runtime(s)':'',fit.excluded?fit.excluded+' questionable runtime(s) excluded':'',fit.comparableModes?.length?'Comparable fundraising modes: '+fit.comparableModes.join(', '):''].filter(Boolean);
    const peerHtml = fit.titlePeers.map(p=>'<span class="schedule-program-peer"><strong>External title evidence:</strong> '+utils.escapeHtml(scheduleAdvisorPeerLabel(p))+'</span>').join('');
    const relatedHtml=(fit.relatedTitlePeers||[]).map(p=>'<span class="schedule-program-peer"><strong>External experiment — different season or weekday:</strong> '+utils.escapeHtml([p.season,p.day_of_week,p.daypart||'timed result',scheduleAdvisorPeerLabel(p)].filter(Boolean).join(' · '))+'</span>').join('');
    const topicHtml = fit.topicPeers.length?'<span class="schedule-program-peer">External topic evidence: '+utils.escapeHtml([...new Set(fit.topicPeers.map(p=>p.station_name||p.station_code))].join(', '))+' (not title-specific)</span>':'';
    return (fit.comparableDates?.length?'<span class="schedule-program-fit-note">Comparable dates: '+utils.escapeHtml(fit.comparableDates.sort().reverse().map(d=>utils.formatDate(d,d)).join(', '))+'</span>':'')+(caveats.length?'<span class="schedule-program-fit-note">'+utils.escapeHtml(caveats.join(' · '))+'</span>':'')+peerHtml+topicHtml+relatedHtml;
  }

  function renderScheduleAdvisorPanel(schedule = {}, slot = {}, currentPlacement = null, evidence = null) {
    const topics = scheduleAdvisorTopicStats(schedule,slot,evidence);
    const dayStrength = scheduleAdvisorDayStrength(schedule,slot);
    const occurrence = scheduleAdvisorOccurrenceLabel(schedule,slot.dateKey);
    const season = schedulePledgeSeason(schedule), timeLabel = utils.minutesToLabel(Number(slot.minutes||0));
    const active = utils.normalizeLookupKey(state.scheduleProgramTopicFilter||'');
    const topicHtml = topics.length ? topics.map(topic=>{
      const detail = topic.kind==='local'?'WNMU history · '+utils.formatMoney(topic.averageRate)+'/hr · '+topic.count+' airings / '+topic.drives+' drives'+(topic.estimates?' · estimated runtime':''):'External evidence — worth testing · '+(topic.count?'Limited WNMU history':'No comparable WNMU results')+' · '+[...new Set(topic.peers.map(p=>p.station_name||p.station_code))].join(', ');
      return scheduleAdvisorTopicCard(topic.topic,active,detail,'',topic.kind==='peer'?topic.peers:[]);
    }).join(''):'<div class="schedule-hint">'+(scheduleAdvisorPeerCache.pending?'Checking peer-station reports…':'Insufficient comparable evidence to recommend programming for this slot.')+'</div>';
    const status = scheduleAdvisorPeerCache.error?' · External reports unavailable; reopen to retry.':scheduleAdvisorPeerCache.pending?' · Checking external reports…':'';
    return '<section class="schedule-advisor-panel" aria-label="Best fit recommendations"><div class="schedule-advisor-heading"><div><strong>Best fit for this slot</strong><span>'+utils.escapeHtml(occurrence+' · '+timeLabel+' · '+season+' pledge')+'</span></div><div class="schedule-advisor-day"><strong>'+utils.escapeHtml(scheduleAdvisorDaypart(slot.minutes).replace('-',' '))+'</strong><span>Same season · weekday · daypart</span><span>Day-wide context: '+utils.escapeHtml(dayStrength.label+' · '+dayStrength.detail)+'</span></div></div><div class="schedule-advisor-copy">WNMU evidence: at least two comparable airings across two fundraisers. External results are not WNMU projections.'+utils.escapeHtml(status)+'</div><div class="schedule-advisor-topics">'+topicHtml+'</div>'+scheduleAdvisorExplorationHtml(schedule,slot,evidence||scheduleAdvisorEvidence(schedule,slot),topics,active)+'</section>';
  }

  function openScheduleAdvisorTopic(topic = '') {
    const nextTopic = utils.normalizeText(topic || '');
    if (!nextTopic) return false;
    state.scheduleProgramTopicFilter = nextTopic;
    if (els.scheduleProgramTopicSelect) els.scheduleProgramTopicSelect.value = nextTopic;
    renderProgramPicker({ resultsOnly: true });
    window.requestAnimationFrame(() => {
      const results = els.scheduleProgramResults || document.getElementById('schedule-program-results');
      if (results) {
        results.scrollIntoView({ behavior: 'smooth', block: 'start' });
        results.classList.add('schedule-results-highlight');
        window.setTimeout(() => results.classList.remove('schedule-results-highlight'), 900);
      }
    });
    return true;
  }

  function closeScheduleAdvisorTopic() {
    state.scheduleProgramTopicFilter = '';
    if (els.scheduleProgramTopicSelect) els.scheduleProgramTopicSelect.value = '';
    renderProgramPicker({ resultsOnly: true });
    window.requestAnimationFrame(() => {
      const advisor = document.querySelector('.schedule-advisor-panel');
      if (advisor) advisor.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return true;
  }

  // Keep topic cards in their original reading order while letting shorter
  // columns accept the next card without waiting for the tallest card.
  let scheduleAdvisorMasonryObserver = null;
  let scheduleAdvisorMasonryFrame = 0;

  function clearScheduleAdvisorMasonry() {
    scheduleAdvisorMasonryObserver?.disconnect();
    scheduleAdvisorMasonryObserver = null;
    if (scheduleAdvisorMasonryFrame) window.cancelAnimationFrame(scheduleAdvisorMasonryFrame);
    scheduleAdvisorMasonryFrame = 0;
  }

  function layoutScheduleAdvisorMasonry(host) {
    if (!host || !host.isConnected || !host.getBoundingClientRect().width) return;
    host.querySelectorAll('.schedule-advisor-topics').forEach(grid=>{
      const cards = [...grid.children].filter(node=>node.classList.contains('schedule-advisor-card'));
      if (cards.length < 2) return;
      grid.classList.add('schedule-advisor-masonry');
      const style = window.getComputedStyle(grid);
      const unit = parseFloat(style.gridAutoRows) || 4;
      const gap = parseFloat(style.columnGap) || 8;
      const spans = cards.map(card=>Math.max(1,Math.ceil((card.getBoundingClientRect().height + gap) / unit)));
      cards.forEach((card,index)=>{
        const value = 'span '+spans[index];
        if (card.style.gridRowEnd !== value) card.style.gridRowEnd = value;
      });
    });
  }

  function setupScheduleAdvisorMasonry() {
    clearScheduleAdvisorMasonry();
    const host = document.getElementById('schedule-placeholder-controls');
    if (!host || typeof ResizeObserver !== 'function') return;
    const grids = [...host.querySelectorAll('.schedule-advisor-topics')].filter(grid=>grid.children.length>1);
    if (!grids.length) return;
    const queue = ()=>{
      if (scheduleAdvisorMasonryFrame) return;
      scheduleAdvisorMasonryFrame = window.requestAnimationFrame(()=>{
        scheduleAdvisorMasonryFrame = 0;
        layoutScheduleAdvisorMasonry(host);
      });
    };
    scheduleAdvisorMasonryObserver = new ResizeObserver(queue);
    grids.forEach(grid=>{
      scheduleAdvisorMasonryObserver.observe(grid);
      [...grid.children].filter(card=>card.classList.contains('schedule-advisor-card')).forEach(card=>scheduleAdvisorMasonryObserver.observe(card));
    });
    // The first layout is synchronous when the picker is already visible.
    layoutScheduleAdvisorMasonry(host);
    queue();
  }

  function bindScheduleAdvisorTopicButtons() {
    const host = document.getElementById('schedule-placeholder-controls');
    if (!host) return;
    host.querySelectorAll('[data-schedule-advisor-topic]').forEach((button) => {
      if (button.dataset.advisorBound === 'true') return;
      button.dataset.advisorBound = 'true';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openScheduleAdvisorTopic(button.dataset.scheduleAdvisorTopic || '');
      });
    });
  }

  function ensureScheduleAdvisorFilterControl(editable = false) {
    const row = document.querySelector('.schedule-picker-filters-row');
    if (!row) return;
    if (!document.getElementById('schedule-filter-new-fundraiser')) {
      row.insertAdjacentHTML('afterbegin', `
        <label class="schedule-inline-check" title="Only show titles that have not already been scheduled in this fundraiser.">
          <input id="schedule-filter-new-fundraiser" type="checkbox">
          <span>New this fundraiser</span>
        </label>
      `);
    }
    const checkbox = document.getElementById('schedule-filter-new-fundraiser');
    if (checkbox) {
      checkbox.checked = Boolean(state.scheduleFilterNewThisFundraiser);
      checkbox.disabled = !editable;
    }
  }

  function defaultScheduleTitle(startDate, endDate) {
    if (!startDate || !endDate) return 'New fundraiser';
    return `Fundraiser ${utils.formatDate(startDate)} – ${utils.formatDate(endDate)}`;
  }

  function renderProgramTitleLink(programId, title, { html = '', className = '', nested = false, titleAttr = '' } = {}) {
    return App.programLinks.render({
      programId,
      title,
      html: html || `<strong>${utils.escapeHtml(title || 'Untitled program')}</strong>`,
      className,
      nested,
      titleAttr
    });
  }

  let scheduleExpectationRefreshFrame = 0;
  function refreshScheduleExpectationViews() {
    if (scheduleExpectationRefreshFrame) return;
    scheduleExpectationRefreshFrame=window.requestAnimationFrame(()=>{
      scheduleExpectationRefreshFrame=0;
      if (!getActiveSchedule()) return;
      if (state.activeWorkspace==='scheduling') renderScheduleGrid();
      renderHomeDriveSummary();
    });
  }

  function requestScheduleExpectationData() {
    if (state.performance?.ready || state.scheduleExpectationLoading || !state.client || !App.performanceUi?.refreshData) return;
    state.scheduleExpectationLoading = true;
    App.performanceUi.refreshData({ silent: true })
      .then(refreshScheduleExpectationViews)
      .catch(() => {})
      .finally(() => {
        state.scheduleExpectationLoading = false;
      });
  }

  function scheduleExpectationBadgeHtml(placement, dateKey, startMinutes) {
    if (!placement || placement.isNonPledge || !App.performanceUi?.getScheduleExpectationForPlacement) return '';
    if (!App.auth?.canEdit?.()) return '';
    try {
      const expectation = App.performanceUi.getScheduleExpectationForPlacement(placement, dateKey, startMinutes);
      if (!expectation) return '';
      const evidenceClass = expectation.evidenceMode === 'overall_title' ? 'overall-fallback' : 'exact-slot';
      return `<span class="schedule-placement-expectation ${utils.escapeHtml(expectation.tone)} ${utils.escapeHtml(evidenceClass)}" aria-label="${utils.escapeHtml(expectation.tooltip)}" title="${utils.escapeHtml(expectation.tooltip)}">${utils.escapeHtml(expectation.symbol)}</span>`;
    } catch (error) {
      console.warn('Schedule slot-fit badge failed for placement.', error);
      return '';
    }
  }

  function getScheduleDateSpanInfo(schedule = {}) {
    const startKey = utils.normalizeText(schedule?.startDate);
    const endKey = utils.normalizeText(schedule?.endDate);
    if (!startKey || !endKey) return { ok: false, reason: 'This fundraiser is missing a start or end date.', days: 0 };
    const start = new Date(`${startKey}T00:00:00`);
    const end = new Date(`${endKey}T00:00:00`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
      return { ok: false, reason: 'This fundraiser has an invalid date range.', days: 0 };
    }
    const days = Math.floor((end - start) / 86400000) + 1;
    if (!Number.isFinite(days) || days > 400) {
      return { ok: false, reason: `This fundraiser spans ${days} days, which is beyond the safe scheduler limit. Remove or fix it before opening.`, days };
    }
    return { ok: true, reason: '', days };
  }

  function normalizePlacementBoolean(value, fallback = false) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (value === 1) return true;
      if (value === 0) return false;
    }
    const text = utils.normalizeText(value).toLowerCase();
    if (!text) return fallback;
    if (['true', 'yes', 'y', '1', 'live', 'has live breaks', 'has live break', 'flagged', 'live break', 'live-break'].includes(text)) return true;
    if (['false', 'no', 'n', '0', 'none', 'no live breaks', 'no live-breaks', 'no live break', 'not live'].includes(text)) return false;
    return fallback;
  }

  function liveBreakSourceObjects(placement = {}) {
    const sources = [placement];
    const nestedKeys = ['__sourcePlacement', 'meta', 'flags', 'scheduleFlags', 'liveBreakMeta', 'liveBreak'];
    nestedKeys.forEach((key) => {
      const value = placement?.[key];
      if (value && typeof value === 'object' && !sources.includes(value)) sources.push(value);
    });
    return sources.filter(Boolean);
  }

  function canonicalScheduleLiveBreakFlag(placement = {}) {
    const sources = liveBreakSourceObjects(placement);
    const noteKeys = [
      'liveBreakNotes',
      'live_break_notes',
      'liveBreakNote',
      'live_break_note',
      'liveNotes',
      'live_notes',
      'liveEventNotes',
      'live_event_notes'
    ];
    const flagKeys = [
      'liveBreakFlag',
      'scheduleLiveBreakFlag',
      'hasLiveBreakFlag',
      'isLiveBreakFlag',
      'live_break_flag',
      'schedule_live_break_flag',
      'has_live_break_flag',
      'is_live_break_flag',
      'liveBreak',
      'live_break',
      'liveBreaks',
      'live_breaks',
      'hasLiveBreak',
      'has_live_break',
      'isLiveBreak',
      'is_live_break',
      'liveFlag',
      'live_flag',
      'liveEvent',
      'live_event',
      'isLiveEvent',
      'is_live_event',
      'livePledgeFlag',
      'live_pledge_flag'
    ];

    const values = [];
    let hasNotes = false;
    sources.forEach((source) => {
      noteKeys.forEach((key) => {
        if (utils.normalizeText(source?.[key] || '')) hasNotes = true;
      });
      flagKeys.forEach((key) => values.push(source?.[key]));
    });

    // Truthy saved fields and notes win. A stale false alias must not hide a saved LIVE badge.
    for (const value of values) {
      if (normalizePlacementBoolean(value, null) === true) return true;
    }
    if (hasNotes) return true;
    for (const value of values) {
      if (normalizePlacementBoolean(value, null) === false) return false;
    }
    return false;
  }

  const BREAK_MODES = Object.freeze({
    PHONES_STAFFED: 'phones_staffed',
    WEB_ONLY: 'web_only',
    LIVE: 'live'
  });

  function normalizeBreakMode(value = '') {
    const raw = utils.normalizeText(value).toLowerCase().replace(/[\s-]+/g, '_');
    if (['phones_staffed', 'phones', 'phone', 'staffed', 'phone_staffed'].includes(raw)) return BREAK_MODES.PHONES_STAFFED;
    if (['web_only', 'web', 'online_only', 'webonly'].includes(raw)) return BREAK_MODES.WEB_ONLY;
    if (['live', 'live_break', 'live_breaks'].includes(raw)) return BREAK_MODES.LIVE;
    return '';
  }

  function breakModeLabel(value = '') {
    const mode = normalizeBreakMode(value);
    if (mode === BREAK_MODES.LIVE) return 'Live';
    if (mode === BREAK_MODES.WEB_ONLY) return 'Web-only';
    if (mode === BREAK_MODES.PHONES_STAFFED) return 'Phones staffed';
    return '';
  }
  const PLEDGE_BREAK_PACKAGE_TYPES = new Set(['PE','HDPE','PEL','PE/PEL','PHDPE','PR']);

  function schedulePackageType(row = {}) {
    return utils.normalizeText(utils.firstNonEmpty(row?.package_type, row?.packageType, row?.package, '')).toUpperCase();
  }

  function scheduleDetailBreakSeconds(detail = {}) {
    return normalizeScheduledTimingRows(detail?.timings || [])
      .reduce((sum, entry) => sum + (Number.isFinite(entry.breakSeconds) ? Math.max(0, entry.breakSeconds) : 0), 0);
  }

  function scheduleRowSupportsBreakMode(row = {}, detail = null) {
    if (!row || row?.__external_source_name) return false;
    if (PLEDGE_BREAK_PACKAGE_TYPES.has(schedulePackageType(row))) return true;
    return scheduleDetailBreakSeconds(detail || {}) >= 900;
  }

  async function resolveScheduleRowSupportsBreakMode(row = {}) {
    if (scheduleRowSupportsBreakMode(row)) return true;
    const detailKey = scheduleRowLookupId(row);
    if (!detailKey || !state.client) return false;
    await ensureScheduledDetailsBatch([detailKey]);
    const cache = state.scheduleDetailCache?.[detailKey];
    return scheduleRowSupportsBreakMode(row, cache?.detail || null);
  }


  function defaultBreakModeForMinutes(startMinutes = 0) {
    const minutes = ((Number(startMinutes || 0) % 1440) + 1440) % 1440;
    return minutes >= (17 * 60) && minutes < (19 * 60)
      ? BREAK_MODES.WEB_ONLY
      : BREAK_MODES.PHONES_STAFFED;
  }

  function canonicalScheduleBreakMode(placement = {}) {
    const sources = liveBreakSourceObjects(placement);
    const modeKeys = [
      'breakMode', 'break_mode', 'pledgeBreakMode', 'pledge_break_mode',
      'fundraisingMode', 'fundraising_mode', 'responseMode', 'response_mode'
    ];
    for (const source of sources) {
      for (const key of modeKeys) {
        const mode = normalizeBreakMode(source?.[key]);
        if (mode) return mode;
      }
    }
    if (canonicalScheduleLiveBreakFlag(placement)) return BREAK_MODES.LIVE;
    return '';
  }

  function breakModeSourceValue(placement = {}) {
    const raw = utils.normalizeText(placement?.breakModeSource || placement?.break_mode_source || '');
    if (raw) return raw;
    return canonicalScheduleBreakMode(placement) ? 'legacy' : '';
  }

  function placementLooksNonSpecific(placement = {}) {
    return utils.isNonSpecificRow({
      isNonSpecific: placement?.isNonSpecific,
      is_non_specific: placement?.isNonSpecific,
      imported_program_title: placement?.programTitle,
      program_title: placement?.programTitle,
      title: placement?.programTitle,
      name: placement?.programTitle,
      nola_code: placement?.nolaCode || placement?.nola || '',
      nola: placement?.nolaCode || placement?.nola || '',
      program_nola: placement?.nolaCode || placement?.nola || ''
    });
  }

  function normalizeScheduleWindow(schedule = {}) {
    const next = { ...schedule };
    // Default to civil days with one-hour lead and two-hour tail.
    next.dayStartMinutes = -60;
    next.dayEndMinutes = 1560;
    next.dayStartHour = -1;
    next.dayEndHour = 26;
    next.placements = (Array.isArray(next.placements) ? next.placements : []).map((placement) => ({
      ...placement,
      breakMode: canonicalScheduleBreakMode(placement),
      breakModeSource: breakModeSourceValue(placement),
      liveBreakFlag: canonicalScheduleBreakMode(placement) === BREAK_MODES.LIVE,
      liveBreakNotes: canonicalScheduleBreakMode(placement) === BREAK_MODES.LIVE
        ? utils.normalizeText(placement?.liveBreakNotes || placement?.live_break_notes || placement?.liveNotes || placement?.live_notes || '')
        : '',
      isNonPledge: normalizePlacementBoolean(placement?.isNonPledge, Boolean(placement?.isNonPledge)),
      importedFromReport: normalizePlacementBoolean(placement?.importedFromReport, Boolean(placement?.importedFromReport)),
      manualResultRecorded: normalizePlacementBoolean(placement?.manualResultRecorded, Boolean(placement?.manualResultRecorded)),
      manualBroadcastDollars: Number.isFinite(Number(placement?.manualBroadcastDollars)) ? Number(placement.manualBroadcastDollars) : 0,
      manualPledgeCount: Number.isFinite(Number(placement?.manualPledgeCount)) ? Math.max(0, Math.trunc(Number(placement.manualPledgeCount))) : 0,
      manualResultUpdatedAt: utils.normalizeText(placement?.manualResultUpdatedAt || ''),
      breakInfoComplete: normalizePlacementBoolean(placement?.breakInfoComplete, Boolean(placement?.breakInfoComplete)),
      transferredToStation: normalizePlacementBoolean(placement?.transferredToStation, Boolean(placement?.transferredToStation))
    }));
    next.fundraisingWindows = normalizedFundraisingWindows(next);
    return next;
  }

  function scheduleManualMoneyTotal(schedule = {}) {
    return (Number(schedule?.onlineDollars || 0) || 0)
      + (Number(schedule?.mailDollars || 0) || 0)
      + (Number(schedule?.goalDollars || 0) || 0);
  }

  function scheduleLooksAutoImported(schedule = {}) {
  if (schedule?.meta?.autoCreatedFromReports === true) return true;
  if (schedule?.meta?.autoCreatedFromReports === false) return false;
  const titleKey = utils.normalizeLookupKey(schedule?.title || '');
  if (titleKey.startsWith('imported pledge')) return true;
  const hasImportedIdentity = Boolean(schedule?.meta?.importedFromReports)
    || Boolean(utils.normalizeText(schedule?.meta?.importedFundraiserKey || ''));
  return hasImportedIdentity && !scheduleHasManualOrUserContent(schedule);
}


  function scheduleSameRangePreferenceScore(schedule = {}) {
    let score = 0;
    const moneyTotal = scheduleManualMoneyTotal(schedule);
    if (moneyTotal > 0) score += 1000000 + Math.min(999999, Math.round(moneyTotal));
    if (!scheduleLooksAutoImported(schedule)) score += 100000;
    if ((schedule?.placements || []).some((placement) => !placement?.importedFromReport)) score += 50000;
    if (normalizedFundraisingWindows(schedule).length) score += 40000;
    if ((schedule?.placements || []).some((placement) => placement?.importedFromReport)) score += 10000;
    if (schedule?.meta?.importedTotalsHydratedFromAirings) score += 5000;
    const updated = Date.parse(schedule?.updatedAt || schedule?.updated_at || schedule?.createdAt || '');
    if (Number.isFinite(updated)) score += Math.floor(updated / 1000000000);
    return score;
  }

  function sameDateRangeSchedules(startDate = '', endDate = '', exceptId = '') {
    const startKey = utils.normalizeText(startDate);
    const endKey = utils.normalizeText(endDate);
    if (!(startKey && endKey)) return [];
    return (state.schedules || []).filter((item) => {
      if (exceptId && utils.normalizeText(item?.id) === utils.normalizeText(exceptId)) return false;
      return utils.normalizeText(item?.startDate) === startKey && utils.normalizeText(item?.endDate) === endKey;
    }).sort((a, b) => scheduleSameRangePreferenceScore(b) - scheduleSameRangePreferenceScore(a));
  }

  function bestScheduleForDateRange(startDate = '', endDate = '', exceptId = '') {
    return sameDateRangeSchedules(startDate, endDate, exceptId)[0] || null;
  }

  function deleteScheduleWarningText(schedule = {}) {
    const placementCount = Array.isArray(schedule?.placements) ? schedule.placements.length : 0;
    const dateRange = `${utils.formatDate(schedule?.startDate)} – ${utils.formatDate(schedule?.endDate)}`;
    const moneyLines = [
      `Broadcast: ${utils.formatMoney(scheduleBroadcastTotal(schedule))}`,
      `Online: ${utils.formatMoney(Number(schedule?.onlineDollars || 0) || 0)}`,
      `Mail: ${mailTrackingState(schedule)===false?'N/A':mailTrackingState(schedule)==null?'Pending':utils.formatMoney(Number(schedule?.mailDollars || 0) || 0)}`,
      `Goal: ${utils.formatMoney(Number(schedule?.goalDollars || 0) || 0)}`,
      `Total raised: ${utils.formatMoney(scheduleGrandTotal(schedule))}`
    ].join('\n');
    return [
      'ARE YOU FUCKING CRAZY?',
      '',
      'This will permanently delete this fundraiser schedule row:',
      '',
      schedule?.title || 'Untitled fundraiser',
      dateRange,
      `${utils.formatCount(placementCount)} scheduled block${placementCount === 1 ? '' : 's'}`,
      `${utils.formatCount(normalizedFundraisingWindows(schedule).length)} fundraising window${normalizedFundraisingWindows(schedule).length === 1 ? '' : 's'}`,
      moneyLines,
      '',
      'This does NOT delete imported pledge report rows, but it DOES remove this fundraiser calendar from the app.',
      '',
      'Click OK only if this is the wrong duplicate fundraiser.'
    ].join('\n');
  }

  async function requestDeleteSchedule(scheduleId = '') {
    if (!canScheduleEdit()) { setNotice('Sign in as admin to delete fundraiser schedules.', 'warn'); return false; }
    const schedule = (state.schedules || []).find((item) => item.id === scheduleId) || null;
    if (!schedule) { setNotice('That fundraiser schedule is not loaded anymore.', 'warn'); renderScheduleList(); return false; }
    const duplicateCount = sameDateRangeSchedules(schedule.startDate, schedule.endDate).length;
    if (!window.confirm(deleteScheduleWarningText(schedule))) {
      setNotice('Fundraiser delete cancelled. Nothing was removed.', 'warn');
      renderScheduleList();
      return false;
    }
    const typed = window.prompt(`Type DELETE to remove "${schedule.title || 'Untitled fundraiser'}".${duplicateCount > 1 ? ' There are duplicate fundraisers with this same date range.' : ''}`);
    if (String(typed || '').trim() !== 'DELETE') {
      setNotice('Fundraiser delete cancelled because DELETE was not typed. Nothing was removed.', 'warn');
      renderScheduleList();
      return false;
    }
    const deletedTitle = schedule.title || 'Untitled fundraiser';
    await deleteScheduleRecord(schedule.id);
    setNotice(`Deleted fundraiser schedule ${deletedTitle}. ${state.scheduleSyncMessage || ''}`.trim());
    return true;
  }

  function sortSchedulesNewestFirst(items = []) {
    const source = [...items];
    const preferenceScores = new Map(source.map((item) => [item, scheduleSameRangePreferenceScore(item)]));
    return source.sort((a, b) => {
      const aRange = `${utils.normalizeText(a.startDate) || ''}|${utils.normalizeText(a.endDate) || ''}`;
      const bRange = `${utils.normalizeText(b.startDate) || ''}|${utils.normalizeText(b.endDate) || ''}`;
      if (aRange && aRange === bRange) {
        const preferenceDelta = Number(preferenceScores.get(b) || 0) - Number(preferenceScores.get(a) || 0);
        if (preferenceDelta !== 0) return preferenceDelta;
      }
      const aKey = `${utils.normalizeText(a.endDate) || ''}|${utils.normalizeText(a.startDate) || ''}|${utils.normalizeText(a.createdAt) || ''}`;
      const bKey = `${utils.normalizeText(b.endDate) || ''}|${utils.normalizeText(b.startDate) || ''}|${utils.normalizeText(b.createdAt) || ''}`;
      return bKey.localeCompare(aKey);
    });
  }

  async function loadSchedules() {
    const loadHadClient = Boolean(state.client);
    const cachedRows = utils.storageGet(constants.SCHEDULE_STORAGE_KEY, []);
    const cachedSchedules = sortSchedulesNewestFirst(
      (Array.isArray(cachedRows) ? cachedRows : []).map((schedule) => normalizeScheduleWindow(schedule))
    );

    if (cachedSchedules.length) {
      state.schedules = cachedSchedules;
      ensureCurrentScheduleApplied();
      state.scheduleSyncMessage = state.client
        ? 'Showing cached fundraisers while current Supabase data loads…'
        : 'Fundraisers are saved only in this browser.';
      renderScheduleList();
      renderHomeDriveSummary();
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
    }

    let loaded = cachedSchedules;
    let remoteLoaded = false;
    if (state.client) {
      await App.data.probeScheduleStore();
      if (state.scheduleStoreMode === 'remote') {
        try {
          const remoteRows = await App.data.fetchSchedulesRemote();
          loaded = sortSchedulesNewestFirst((Array.isArray(remoteRows) ? remoteRows : []).map((schedule) => normalizeScheduleWindow(schedule)));
          remoteLoaded = true;
          state.scheduleSyncMessage = 'Fundraisers sync through Supabase.';
        } catch (error) {
          console.warn('Remote schedule load failed.', error);
          state.scheduleStoreMode = 'local';
          state.scheduleSyncMessage = cachedSchedules.length
            ? `Remote fundraiser sync failed. Showing the cached browser copy. ${error.message || ''}`.trim()
            : `Remote fundraiser sync failed. Using this browser only. ${error.message || ''}`.trim();
        }
      }
    }

    if (state.scheduleStoreMode !== 'remote' && !cachedSchedules.length) {
      loaded = sortSchedulesNewestFirst(
        (Array.isArray(cachedRows) ? cachedRows : []).map((schedule) => normalizeScheduleWindow(schedule))
      );
      if (!state.scheduleSyncMessage) state.scheduleSyncMessage = 'Fundraisers are saved only in this browser.';
    }

    state.schedules = Array.isArray(loaded) ? loaded : [];
    if (remoteLoaded) utils.storageSet(constants.SCHEDULE_STORAGE_KEY, state.schedules);
    schedulesLoadedWithClient = loadHadClient;
    scheduleUndoStacks.clear();
    state.schedulingReady = true;
    ensureCurrentScheduleApplied();
    renderScheduleList();
    renderHomeDriveSummary();
  }

  function scheduleDistanceFromToday(schedule = {}, todayKey = utils.dateKeyFromDate(new Date())) {
    const info = getScheduleDateSpanInfo(schedule);
    if (!info.ok) return Number.POSITIVE_INFINITY;
    const start = utils.normalizeText(schedule.startDate);
    const end = utils.normalizeText(schedule.endDate || start);
    if (!todayKey || !start || !end) return Number.POSITIVE_INFINITY;
    if (todayKey >= start && todayKey <= end) return 0;
    if (todayKey < start) {
      const distance = daysBetweenDateKeys(todayKey, start);
      return Number.isFinite(distance) ? Math.abs(distance) : Number.POSITIVE_INFINITY;
    }
    const distance = daysBetweenDateKeys(end, todayKey);
    return Number.isFinite(distance) ? Math.abs(distance) : Number.POSITIVE_INFINITY;
  }

  function closestScheduleToToday(items = [], todayKey = utils.dateKeyFromDate(new Date())) {
    const valid = [...(Array.isArray(items) ? items : [])]
      .filter((item) => getScheduleDateSpanInfo(item).ok);
    if (!valid.length) return null;

    const current = valid.find((item) => {
      const start = utils.normalizeText(item.startDate);
      const end = utils.normalizeText(item.endDate || start);
      return start && end && todayKey >= start && todayKey <= end;
    });
    if (current) return current;

    const upcoming = valid
      .filter((item) => utils.normalizeText(item.startDate) > todayKey)
      .sort((a, b) => utils.normalizeText(a.startDate).localeCompare(utils.normalizeText(b.startDate)))[0] || null;
    const latestPast = valid
      .filter((item) => utils.normalizeText(item.endDate || item.startDate) < todayKey)
      .sort((a, b) => utils.normalizeText(b.endDate || b.startDate).localeCompare(utils.normalizeText(a.endDate || a.startDate)))[0] || null;

    if (upcoming && latestPast) {
      const daysSincePast = daysBetweenDateKeys(utils.normalizeText(latestPast.endDate || latestPast.startDate), todayKey);
      if (Number.isFinite(daysSincePast) && daysSincePast > SCHEDULE_STALE_DEFAULT_DAYS) return upcoming;
    }

    return valid
      .sort((a, b) => {
        const aDistance = scheduleDistanceFromToday(a, todayKey);
        const bDistance = scheduleDistanceFromToday(b, todayKey);
        if (aDistance !== bDistance) return aDistance - bDistance;
        const aUpcoming = utils.normalizeText(a.startDate) > todayKey;
        const bUpcoming = utils.normalizeText(b.startDate) > todayKey;
        if (aUpcoming !== bUpcoming) return aUpcoming ? -1 : 1;
        if (aUpcoming && bUpcoming) return utils.normalizeText(a.startDate).localeCompare(utils.normalizeText(b.startDate));
        return utils.normalizeText(b.endDate).localeCompare(utils.normalizeText(a.endDate));
      })[0] || null;
  }

  function ensureCurrentScheduleApplied() {
    const ordered = sortSchedulesNewestFirst(state.schedules || []);
    if (!ordered.length) {
      state.activeScheduleId = '';
      return null;
    }
    let activeSchedule = getActiveSchedule();
    const activeInfo = activeSchedule ? getScheduleDateSpanInfo(activeSchedule) : null;
    if (!state.activeScheduleId || !activeSchedule || !activeInfo?.ok) {
      activeSchedule = closestScheduleToToday(ordered) || ordered.find((item) => getScheduleDateSpanInfo(item).ok) || ordered[0] || null;
      state.activeScheduleId = activeSchedule?.id || '';
    }
    if (activeSchedule && getScheduleDateSpanInfo(activeSchedule).ok) applyScheduleToView(activeSchedule);
    return activeSchedule;
  }

  function scheduleWarmupDelay(defer = true) {
    if (!defer) return Promise.resolve();
    return new Promise((resolve) => {
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(resolve, { timeout: 1600 });
        return;
      }
      window.setTimeout(resolve, 350);
    });
  }

  async function warmup(options = {}) {
    const defer = options.defer !== false;
    const renderHidden = options.renderHidden !== false;
    const needsClientReload = Boolean(state.client && !schedulesLoadedWithClient);
    if (state.schedulingReady && !needsClientReload) {
      ensureCurrentScheduleApplied();
      renderHomeDriveSummary();
      if (renderHidden) renderAll();
      return true;
    }
    if (state.schedulingWarmupPromise) return state.schedulingWarmupPromise;

    state.schedulingWarmupPromise = (async () => {
      await scheduleWarmupDelay(defer);
      const shouldLoad = !state.schedulingReady || Boolean(state.client && !schedulesLoadedWithClient);
      if (shouldLoad) await loadSchedules();
      ensureCurrentScheduleApplied();
      renderHomeDriveSummary();
      if (renderHidden) renderAll();
      return true;
    })().finally(() => {
      state.schedulingWarmupPromise = null;
    });

    return state.schedulingWarmupPromise;
  }

  // Data Health links target a saved fundraiser, optionally an exact existing airing.
  // Never open or edit another fundraiser if the requested ID cannot be found.
  function openPreflightScheduleTarget() {
    if (state.activeWorkspace!=='scheduling') return;
    const url=new URL(window.location.href),id=url.searchParams.get('scheduleId');
    if(!id)return;
    const date=url.searchParams.get('slotDate'),raw=url.searchParams.get('slotMinutes');
    ['scheduleId','slotDate','slotMinutes'].forEach(key=>url.searchParams.delete(key));
    window.history.replaceState(window.history.state,'',url.href);
    if(!activateScheduleById(id,{focusCalendar:true})){
      setNotice('Requested fundraiser could not be opened. No edits were made.','warn');
      return;
    }
    if(!date||raw===null)return;
    const minutes=Number(raw),schedule=getActiveSchedule();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isInteger(minutes)||minutes<0||minutes>=1440)return;
    const exact=(schedule.placements||[]).filter(p=>p.dateKey===date&&Number(p.startMinutes)===minutes);
    if(exact.length!==1){
      setNotice('The referenced airing is not uniquely present in this fundraiser. Review the calendar before editing.','warn');
      return;
    }
    openScheduleModal({dateKey:date,minutes,key:date+'|'+minutes});
  }

  async function ensureReady() {
    ensureScheduleAdvisorPeers();
    const needsClientReload = Boolean(state.client && !schedulesLoadedWithClient);
    if (!state.schedulingReady || needsClientReload) {
      if (state.schedulingWarmupPromise) await state.schedulingWarmupPromise;
      else await warmup({ defer: false, renderHidden: false });
    }
    ensureCurrentScheduleApplied();
    renderScheduleList();
    renderScheduleForm();
    renderHomeDriveSummary();
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
    renderAll();
    openPreflightScheduleTarget();

    if (!state.performance?.ready && !state.scheduleExpectationLoading && App.performanceUi?.refreshData) {
      requestScheduleExpectationData();
    }

  }

  function cloneScheduleForPersistence(schedule = {}) {
    try {
      return JSON.parse(JSON.stringify(schedule || {}));
    } catch (_error) {
      return {
        ...schedule,
        placements: [...(schedule?.placements || [])],
        slotNotes: { ...(schedule?.slotNotes || {}) },
        meta: { ...(schedule?.meta || {}) }
      };
    }
  }

  async function persistSchedules(schedule, options = {}) {
    state.scheduleSlotRescueCache = {};
    if (!schedule) return false;
    const requireRemote = Boolean(options.requireRemote);
    const key = utils.normalizeText(schedule?.id || '') || '__schedule__';
    const previous = scheduleSaveQueues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      // Snapshot only when this save reaches the head of the queue. That way a later
      // placement added while an earlier request is in flight cannot be overwritten
      // by an older full-row Supabase upsert completing out of order.
      const snapshot = cloneScheduleForPersistence(schedule);
      if (state.scheduleStoreMode === 'remote' && state.client) {
        try {
          const saved=await App.data.upsertScheduleRemote(snapshot,options.financialEdit||null);
          const d=saved.schedule_data;
          for(const key of ['onlineDollars','mailDollars','goalDollars']) schedule[key]=Number(d[key]||0);
          schedule.meta={...(schedule.meta||{})};
          for(const key of ['onlineTracked','mailTracked']){
            const value=d[key]??d.meta?.[key];
            if(value==null){delete schedule[key];delete schedule.meta[key];}
            else{schedule[key]=value;schedule.meta[key]=value;}
          }
          for(const key of ['financialRevision','financialEvidence']) schedule.meta[key]=d.meta?.[key];
          schedule.updatedAt=saved.updated_at;
          if(state.activeScheduleId===schedule.id){
            for(const key of ['onlineDollars','mailDollars','goalDollars'])state.scheduleDraft[key]=schedule[key];
          }
          utils.storageSet(constants.SCHEDULE_STORAGE_KEY, state.schedules);
          state.scheduleSyncMessage = 'Fundraisers sync through Supabase.';
          return true;
        } catch (error) {
          console.warn('Remote schedule save failed.', error);
          if (requireRemote) {
            state.scheduleSyncMessage = `Remote save failed. Manual fundraiser dollars were NOT saved to Supabase. ${error.message || ''}`.trim();
            throw error;
          }
          state.scheduleStoreMode = 'local';
          state.scheduleSyncMessage = `Remote save failed. Using this browser only. ${error.message || ''}`.trim();
        }
      }
      if (requireRemote) {
        state.scheduleSyncMessage = 'Manual fundraiser dollars were NOT saved because Supabase schedule sync is unavailable.';
        return false;
      }
      utils.storageSet(constants.SCHEDULE_STORAGE_KEY, state.schedules);
      return false;
    });
    scheduleSaveQueues.set(key, task);
    try {
      return await task;
    } finally {
      if (scheduleSaveQueues.get(key) === task) scheduleSaveQueues.delete(key);
    }
  }

  async function deleteScheduleRecord(scheduleId) {
    state.scheduleSlotRescueCache = {};
    state.schedules = state.schedules.filter((item) => item.id !== scheduleId);
    scheduleUndoStacks.delete(utils.normalizeText(scheduleId) || '__schedule__');
    if (state.activeScheduleId === scheduleId) state.activeScheduleId = state.schedules[0]?.id || '';
    if (state.scheduleStoreMode === 'remote' && state.client) {
      try {
        await App.data.deleteScheduleRemote(scheduleId);
      } catch (error) {
        console.warn('Remote delete failed.', error);
        state.scheduleStoreMode = 'local';
        state.scheduleSyncMessage = `Remote delete failed. Using this browser only. ${error.message || ''}`.trim();
      }
    }
    utils.storageSet(constants.SCHEDULE_STORAGE_KEY, state.schedules);
    renderAll();
  }

  function createScheduleRecord({ title, startDate, endDate, dayStartHour, dayEndHour, dayStartMinutes, dayEndMinutes, onlineDollars = 0, mailDollars = 0, goalDollars = 0, meta = {} }) {
    const resolvedStartMinutes = Number.isFinite(Number(dayStartMinutes)) ? Number(dayStartMinutes) : (Number(dayStartHour || constants.DEFAULT_DAY_START_HOUR) * 60);
    let resolvedEndMinutes = Number.isFinite(Number(dayEndMinutes)) ? Number(dayEndMinutes) : (Number(dayEndHour || constants.DEFAULT_DAY_END_HOUR) * 60);
    if (resolvedEndMinutes <= resolvedStartMinutes) resolvedEndMinutes += 1440;
    return {
      id: utils.makeId('schedule'),
      title: title || defaultScheduleTitle(startDate, endDate),
      startDate,
      endDate,
      dayStartHour: Math.floor(resolvedStartMinutes / 60),
      dayEndHour: Math.floor(resolvedEndMinutes / 60),
      dayStartMinutes: resolvedStartMinutes,
      dayEndMinutes: resolvedEndMinutes,
      createdAt: new Date().toISOString(),
      placements: [],
      slotNotes: {},
      onlineDollars: Number(onlineDollars || 0) || 0,
      mailDollars: Number(mailDollars || 0) || 0,
      goalDollars: Number(goalDollars || 0) || 0,
      meta: meta || {}
    };
  }

  const importedScheduleTotalsHydration = new Map();

  function importedRowsForSchedule(schedule = {}, rows = []) {
    const startKey = utils.normalizeText(schedule?.startDate);
    const endKey = utils.normalizeText(schedule?.endDate);
    if (!(startKey && endKey)) return [];
    return (Array.isArray(rows) ? rows : []).filter((row) => {
      const dateKey = importedRowDateKey(row);
      return dateKey && dateKey >= startKey && dateKey <= endKey;
    });
  }

  function importedTotalsSignature(schedule = {}, rows = []) {
    const latestStamp = (Array.isArray(rows) ? rows : []).reduce((latest, row) => {
      const stamp = utils.normalizeText(row?.updated_at || row?.created_at || row?.imported_at || '');
      return stamp > latest ? stamp : latest;
    }, '');
    const placementResultState = (Array.isArray(schedule?.placements) ? schedule.placements : [])
      .map((placement) => [
        utils.normalizeText(placement?.id || ''),
        utils.normalizeText(placement?.sourceAiringHash || ''),
        String(Number(placement?.importedBroadcastDollars || 0) || 0),
        normalizePlacementBoolean(placement?.manualResultRecorded, false) ? '1' : '0',
        String(Number(placement?.manualBroadcastDollars || 0) || 0),
        String(Number(placement?.manualPledgeCount || 0) || 0)
      ].join(':'))
      .sort()
      .join(',');
    return [
      utils.normalizeText(schedule?.id),
      utils.normalizeText(schedule?.startDate),
      utils.normalizeText(schedule?.endDate),
      String(Array.isArray(rows) ? rows.length : 0),
      latestStamp,
      placementResultState,
      'placement-results-v3'
    ].join('|');
  }

  function applyImportedTotalsToSchedule(schedule = {}, totals = {}, signature = '') {
    if (!schedule) return false;
    const currentMeta = schedule.meta || {};
    const nextMeta = {
      ...currentMeta,
      importedBroadcastTotalDollars: Number(totals.importedBroadcastTotalDollars || 0) || 0,
      importedProgramSpecificBroadcastTotalDollars: Number(totals.importedProgramSpecificBroadcastTotalDollars || 0) || 0,
      importedNonSpecificBroadcastTotalDollars: Number(totals.importedNonSpecificBroadcastTotalDollars || 0) || 0,
      importedPledgesTotal: Number(totals.importedPledgesTotal || 0) || 0,
      reportedBroadcastTotalDollars: Number(totals.reportedBroadcastTotalDollars || 0) || 0,
      importedAiringCount: Number(totals.importedAiringCount||0),
      importedTotalsHydratedFromAirings: true,
      importedTotalsHydratedAt: new Date().toISOString(),
      importedTotalsHydratedSignature: signature
    };
    const changed = JSON.stringify(currentMeta) !== JSON.stringify(nextMeta);
    schedule.meta = nextMeta;
    schedule.__importedTotalsSignature = signature;
    return changed;
  }

  // Report-day coverage is not evidence of an individual zero-dollar airing.
  function isLegacyInferredReportZero(placement = {}) {
    return Boolean(placement.importedFromReport && !placement.sourceAiringHash && !placement.sourceImportBatchId
      && !placement.sourceName && placement.sourceLabel === 'Imported report'
      && Number(placement.importedBroadcastDollars || 0) === 0 && !placementHasManualResult(placement));
  }

  function importedResultIdentityMatches(placement,row) {
    const pid=String(placement?.programId||'').trim();
    const rid=String(row?.manual_match_program_id||row?.program_id||row?.pledge_program_id||'').trim();
    if (pid && rid) return pid===rid;
    if (!rid) return false;
    const title=utils.normalizeLookupKey(placement?.programTitle||'');
    return Boolean(title && title===utils.normalizeLookupKey(row.matched_library_title||row.program_title||row.title||''));
  }

  function currentImportedEvidenceForPlacement(placement = {}, rows = []) {
    if (!placement || placement.isNonPledge || placementLooksNonSpecific(placement)) return null;
    const date=utils.normalizeText(placement.dateKey||'');
    const minutes=Number(placement.startMinutes);
    if (!date || !Number.isFinite(minutes)) return null;
    const matches=(rows||[]).filter(row=>!importedRowIsNonSpecific(row)
      && importedRowDateKey(row)===date && importedRowStartMinutes(row)!=null && Number(importedRowStartMinutes(row))===minutes
      && importedResultIdentityMatches(placement,row));
    if (!matches.length) return null;
    const hash=utils.normalizeText(placement.sourceAiringHash||'');
    const exact=hash && matches.find(row=>utils.normalizeText(row.row_hash||'')===hash);
    if (exact) return {kind:'airing',row:exact};
    if (matches.length!==1) return null;
    return {kind:'airing',row:matches[0]};
  }

  function reconcileSchedulePlacementResults(schedule = {}, rows = []) {
    if (!Array.isArray(schedule?.placements) || !schedule.placements.length) return false;
    let changed=false;
    schedule.placements=schedule.placements.map(placement=>{
      if (!placement || placement.isNonPledge || placementLooksNonSpecific(placement)) return placement;
      const evidence=currentImportedEvidenceForPlacement(placement,rows);
      if (!evidence) {
        const hash=utils.normalizeText(placement.sourceAiringHash||'');
        const invalidated=hash&&rows.some(row=>utils.normalizeText(row.row_hash||'')===hash&&!importedResultIdentityMatches(placement,row));
        if(invalidated){changed=true;return {...placement,importedFromReport:false,importedBroadcastDollars:0,sourceAiringHash:'',sourceImportBatchId:'',sourceName:'',sourceLabel:'',resultEvidenceStatus:'missing_report_row'};}
        if (isLegacyInferredReportZero(placement) && rows.some(row=>importedRowDateKey(row)===placement.dateKey && !importedRowIsNonSpecific(row))) {
          changed=true;
          return {...placement,importedFromReport:false,importedBroadcastDollars:0,sourceLabel:'',resultEvidenceStatus:'missing_report_row'};
        }
        return placement;
      }
      const row=evidence.row;
      const next={...placement,importedFromReport:true,
        importedBroadcastDollars:Number(row.dollars||0)||0,
        sourceAiringHash:utils.normalizeText(row.row_hash||'')||placement.sourceAiringHash||'',
        sourceImportBatchId:utils.normalizeText(row.import_batch_id||'')||placement.sourceImportBatchId||'',
        sourceName:utils.normalizeText(row.source_file_name||'')||placement.sourceName||'',
        sourceLabel:placement.sourceLabel||'Imported report',resultEvidenceStatus:'confirmed_report_row',
        manualResultRecorded:false,manualBroadcastDollars:0,manualPledgeCount:0,manualResultUpdatedAt:''};
      const keys=['importedFromReport','importedBroadcastDollars','sourceAiringHash','sourceImportBatchId','sourceName','sourceLabel','resultEvidenceStatus','manualResultRecorded','manualBroadcastDollars','manualPledgeCount','manualResultUpdatedAt'];
      if(keys.some(key=>next[key]!==placement[key])) changed=true;
      return next;
    });
    return changed;
  }

  async function ensureScheduleImportedTotals(schedule = {}) {
    if (!schedule?.id || !(schedule.startDate && schedule.endDate)) return;
    const key = utils.normalizeText(schedule.id);
    if (importedScheduleTotalsHydration.has(key)) return importedScheduleTotalsHydration.get(key);
    const task = (async () => {
      try {
        const rows = await ensureScheduleImportedAiringsLoaded();
        const signature = importedTotalsSignature(schedule, rows);
        if (schedule.__importedTotalsSignature === signature || schedule?.meta?.importedTotalsHydratedSignature === signature) return;
        const relevantRows = importedRowsForSchedule(schedule, rows);
        const totals = summarizeImportedRows(relevantRows);
        const totalsChanged = applyImportedTotalsToSchedule(schedule, totals, signature);
        const placementsChanged = reconcileSchedulePlacementResults(schedule, relevantRows);
        if (totalsChanged || placementsChanged) {
          await persistSchedules(schedule);
          renderScheduleForm();
          renderHomeDriveSummary();
          renderScheduledProgramDetails();
        }
      } catch (error) {
        console.warn('Unable to hydrate schedule totals from imported airings.', error);
      } finally {
        importedScheduleTotalsHydration.delete(key);
      }
    })();
    importedScheduleTotalsHydration.set(key, task);
    return task;
  }

  function placementHasManualResult(placement = {}) {
    return Boolean(placement && !placement.isNonPledge && normalizePlacementBoolean(placement?.manualResultRecorded, false));
  }

  function placementManualResultDollars(placement = {}) {
    if (!placementHasManualResult(placement)) return 0;
    const value = Number(placement?.manualBroadcastDollars);
    return Number.isFinite(value) ? value : 0;
  }

  function scheduleManualBroadcastTotal(schedule = {}) {
    return (schedule?.placements || []).reduce((sum, placement) => sum + placementManualResultDollars(placement), 0);
  }

  function scheduleManualPledgesTotal(schedule = {}) {
    return (schedule?.placements || []).reduce((sum, placement) => {
      if (!placementHasManualResult(placement)) return sum;
      const value = Number(placement?.manualPledgeCount);
      return sum + (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);
    }, 0);
  }

  function placementBroadcastTotal(schedule = {}) {
    return (schedule?.placements || []).reduce((sum, placement) => {
      const value = Number(placement?.importedBroadcastDollars);
      return sum + (Number.isFinite(value) ? value : 0);
    }, 0);
  }

  function importedRowIsNonSpecific(row = {}) {
    return utils.isNonSpecificRow(row);
  }

  function summarizeImportedRows(rows = []) {
    let importedBroadcastTotalDollars = 0;
    let importedProgramSpecificBroadcastTotalDollars = 0;
    let importedNonSpecificBroadcastTotalDollars = 0;
    let importedPledgesTotal = 0;
    const byFile = new Map();
    (Array.isArray(rows) ? rows : []).forEach((entry) => {
      const row = entry?.row || entry || {};
      const dollars = Number(row?.dollars || 0) || 0;
      importedBroadcastTotalDollars += dollars;
      importedPledgesTotal += Number(row?.pledge_count || row?.pledges || 0) || 0;
      if (importedRowIsNonSpecific(row)) importedNonSpecificBroadcastTotalDollars += dollars;
      else importedProgramSpecificBroadcastTotalDollars += dollars;
      const file = String(row?.source_file_name || '').trim();
      const value = Number(row?.source_report_total_dollars);
      if (!file || !Number.isFinite(value) || value <= 0) return;
      byFile.set(file, Math.max(byFile.get(file) || 0, value));
    });
    let reportedBroadcastTotalDollars = 0;
    byFile.forEach((value) => { reportedBroadcastTotalDollars += value; });
    return {
      importedBroadcastTotalDollars,
      importedProgramSpecificBroadcastTotalDollars,
      importedNonSpecificBroadcastTotalDollars,
      importedPledgesTotal,
      reportedBroadcastTotalDollars,
      importedAiringCount: Array.isArray(rows)?rows.length:0
    };
  }

  function scheduleImportedPledgesTotal(schedule = {}) {
    const metaTotal = Number(schedule?.meta?.importedPledgesTotal);
    return Number.isFinite(metaTotal) && metaTotal > 0 ? metaTotal : 0;
  }

  function schedulePledgesTotal(schedule = {}) {
    return scheduleImportedPledgesTotal(schedule) + scheduleManualPledgesTotal(schedule);
  }

  function scheduleReportedBroadcastTotal(schedule = {}) {
    const reportTotal = Number(schedule?.meta?.reportedBroadcastTotalDollars);
    return Number.isFinite(reportTotal) && reportTotal > 0 ? reportTotal : 0;
  }

  function scheduleImportedProgramSpecificTotal(schedule = {}) {
    const metaTotal = Number(schedule?.meta?.importedProgramSpecificBroadcastTotalDollars);
    if (Number.isFinite(metaTotal) && metaTotal > 0) return metaTotal;
    const placementTotal = placementBroadcastTotal(schedule);
    return Number.isFinite(placementTotal) && placementTotal > 0 ? placementTotal : 0;
  }

  function scheduleImportedNonSpecificTotal(schedule = {}) {
    const metaTotal = Number(schedule?.meta?.importedNonSpecificBroadcastTotalDollars);
    return Number.isFinite(metaTotal) && metaTotal > 0 ? metaTotal : 0;
  }

  function scheduleImportedAiringTotal(schedule = {}) {
    const metaTotal = Number(schedule?.meta?.importedBroadcastTotalDollars);
    if (Number.isFinite(metaTotal) && metaTotal > 0) return metaTotal;
    const detailedTotal = scheduleImportedProgramSpecificTotal(schedule) + scheduleImportedNonSpecificTotal(schedule);
    if (Number.isFinite(detailedTotal) && detailedTotal > 0) return detailedTotal;
    const placementTotal = placementBroadcastTotal(schedule);
    return Number.isFinite(placementTotal) && placementTotal > 0 ? placementTotal : 0;
  }

  function scheduleBroadcastTotal(schedule = {}) {
    const aggregate=Number(schedule.meta?.financialEvidence?.broadcastAggregate?.amount);
    if(Number.isFinite(aggregate)&&Number(schedule.meta?.importedAiringCount||0)===0&&scheduleImportedAiringTotal(schedule)===0)return aggregate;
    const reported = scheduleReportedBroadcastTotal(schedule);
    const importedBase = reported > 0 ? reported : scheduleImportedAiringTotal(schedule);
    return importedBase + scheduleManualBroadcastTotal(schedule);
  }

  function scheduleBroadcastDifference(schedule = {}) {
    const broadcast = scheduleBroadcastTotal(schedule);
    const imported = scheduleImportedAiringTotal(schedule);
    return Math.round(((broadcast || 0) - (imported || 0)) * 100) / 100;
  }

  function placementSignature(placement = {}, importedKey = '') {
    const titleKey = utils.normalizeLookupKey(placement?.programTitle || '');
    return [
      utils.normalizeText(placement?.programId),
      titleKey,
      utils.normalizeText(placement?.dateKey),
      String(Number(placement?.startMinutes || 0) || 0),
      utils.normalizeText(importedKey || placement?.importedFundraiserKey || '')
    ].join('|').toLowerCase();
  }

  function liveBreakPreserveKeys(placement = {}, importedKey = '') {
    const dateKey = utils.normalizeText(placement?.dateKey || '');
    const startMinutes = String(Number(placement?.startMinutes || 0) || 0);
    const programId = utils.normalizeText(placement?.programId || '');
    const titleKey = utils.normalizeLookupKey(placement?.programTitle || '');
    const sourceHash = utils.normalizeText(placement?.sourceAiringHash || '');
    const keys = [];
    if (sourceHash) keys.push(`hash:${sourceHash}`);
    const signature = placementSignature(placement, importedKey);
    if (signature) keys.push(`sig:${signature}`);
    if (dateKey && startMinutes && programId) keys.push(`slot-id:${dateKey}|${startMinutes}|${programId}`.toLowerCase());
    if (dateKey && startMinutes && titleKey) keys.push(`slot-title:${dateKey}|${startMinutes}|${titleKey}`.toLowerCase());
    if (dateKey && titleKey) keys.push(`date-title:${dateKey}|${titleKey}`.toLowerCase());
    return [...new Set(keys.filter(Boolean))];
  }

  function collectLiveBreakPreserveMap(schedule = {}, importedKey = '') {
    const map = new Map();
    (Array.isArray(schedule?.placements) ? schedule.placements : []).forEach((placement) => {
      const mode = canonicalScheduleBreakMode(placement);
      if (!mode) return;
      const value = {
        breakMode: mode,
        breakModeSource: breakModeSourceValue(placement) || 'legacy',
        liveBreakFlag: mode === BREAK_MODES.LIVE,
        liveBreakNotes: mode === BREAK_MODES.LIVE
          ? utils.normalizeText(placement?.liveBreakNotes || placement?.live_break_notes || placement?.liveNotes || placement?.live_notes || '')
          : ''
      };
      liveBreakPreserveKeys(placement, importedKey).forEach((key) => map.set(key, value));
    });
    return map;
  }

  function applyPreservedLiveBreakFlag(placement = {}, preserveMap = new Map(), importedKey = '') {
    if (!placement || !preserveMap?.size) return placement;
    const match = liveBreakPreserveKeys(placement, importedKey).map((key) => preserveMap.get(key)).find(Boolean);
    if (!match) return placement;
    placement.breakMode = normalizeBreakMode(match.breakMode);
    placement.breakModeSource = match.breakModeSource || 'legacy';
    placement.liveBreakFlag = placement.breakMode === BREAK_MODES.LIVE;
    placement.liveBreakNotes = placement.liveBreakFlag ? (match.liveBreakNotes || placement.liveBreakNotes || '') : '';
    return placement;
  }


  function scheduleLiveBreakLookupTokens(placement = {}) {
    const dateKey = utils.normalizeText(placement?.dateKey || '');
    const startMinutes = String(Number(placement?.startMinutes || 0) || 0);
    const id = utils.normalizeText(placement?.id || '');
    const programId = utils.normalizeText(placement?.programId || '');
    const titleKey = utils.normalizeLookupKey(placement?.programTitle || '');
    const hash = utils.normalizeText(placement?.sourceAiringHash || '');
    return new Set([
      id,
      hash,
      programId && dateKey && startMinutes ? `${dateKey}|${startMinutes}|${programId}` : '',
      titleKey && dateKey && startMinutes ? `${dateKey}|${startMinutes}|${titleKey}` : '',
      dateKey && startMinutes ? `${dateKey}|${startMinutes}` : '',
      titleKey && dateKey ? `${dateKey}|${titleKey}` : ''
    ].map((item) => utils.normalizeLookupKey(item || '')).filter(Boolean));
  }

  function scheduleLevelLiveBreakFlag(schedule = {}, placement = {}) {
    const tokens = scheduleLiveBreakLookupTokens(placement);
    if (!tokens.size) return false;
    const candidateKeys = [
      'liveBreakPlacements',
      'liveBreakPlacementIds',
      'liveBreakSlots',
      'liveBreakSlotKeys',
      'liveBreakFlags',
      'liveBreakMap',
      'liveBreakSchedule',
      'liveBreaks',
      'live_breaks',
      'live_break_flags'
    ];
    const candidateContainers = [];
    candidateKeys.forEach((key) => {
      const value = schedule?.[key] || schedule?.meta?.[key] || schedule?.scheduleData?.[key] || schedule?.schedule_data?.[key];
      if (value != null) candidateContainers.push(value);
    });
    const valueMatchesPlacement = (value) => {
      if (value == null) return false;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        const normalized = utils.normalizeLookupKey(value);
        return Boolean(normalized && tokens.has(normalized));
      }
      if (typeof value !== 'object') return false;
      const objectTokens = scheduleLiveBreakLookupTokens({
        id: value.id || value.placementId || value.placement_id || value.schedulePlacementId || value.schedule_placement_id,
        sourceAiringHash: value.sourceAiringHash || value.row_hash || value.airingHash || value.airing_hash,
        programId: value.programId || value.program_id,
        programTitle: value.programTitle || value.title || value.program_title,
        dateKey: value.dateKey || value.date_key || value.air_date,
        startMinutes: value.startMinutes || value.start_minutes || value.minutes
      });
      return [...objectTokens].some((token) => tokens.has(token));
    };
    for (const container of candidateContainers) {
      if (Array.isArray(container)) {
        if (container.some((entry) => {
          if (!valueMatchesPlacement(entry)) return false;
          if (entry && typeof entry === 'object') return canonicalScheduleLiveBreakFlag(entry) || normalizePlacementBoolean(entry.live, true) === true;
          return true;
        })) return true;
      } else if (container && typeof container === 'object') {
        for (const [key, value] of Object.entries(container)) {
          const keyToken = utils.normalizeLookupKey(key);
          if (keyToken && tokens.has(keyToken) && normalizePlacementBoolean(value, true) === true) return true;
          if (valueMatchesPlacement(value) && (canonicalScheduleLiveBreakFlag(value) || normalizePlacementBoolean(value?.live, true) === true)) return true;
        }
      } else if (valueMatchesPlacement(container)) {
        return true;
      }
    }
    return false;
  }

  function calendarPlacementBreakMode(schedule = {}, placement = {}) {
    const direct = canonicalScheduleBreakMode(placement);
    if (direct) return direct;
    if (scheduleLevelLiveBreakFlag(schedule, placement)) return BREAK_MODES.LIVE;
    return '';
  }

  function calendarPlacementIsLive(schedule = {}, placement = {}) {
    return calendarPlacementBreakMode(schedule, placement) === BREAK_MODES.LIVE;
  }

  async function ensureScheduleBroadcastTotal(schedule) {
    return ensureScheduleImportedTotals(schedule);
  }

  function scheduleGrandTotal(schedule = {}) {
    return scheduleBroadcastTotal(schedule) + (Number(schedule?.onlineDollars || 0) || 0) + (Number(schedule?.mailDollars || 0) || 0);
  }

  function scheduleGoalTotal(schedule = {}) {
    return Number(schedule?.goalDollars || schedule?.goal || 0) || 0;
  }

  function scheduleGoalDifference(schedule = {}) {
    // Difference is over/under goal: positive means ahead of goal, negative means short.
    return scheduleGrandTotal(schedule) - scheduleGoalTotal(schedule);
  }

  function goalDifferenceTone(value = 0) {
    const numeric = Number(value || 0) || 0;
    if (numeric < 0) return 'negative';
    if (numeric > 0) return 'positive';
    return 'neutral';
  }

  function applyGoalDifferenceClass(node, value = 0) {
    if (!node) return;
    node.classList.remove('goal-difference-positive', 'goal-difference-negative', 'goal-difference-neutral');
    node.classList.add(`goal-difference-${goalDifferenceTone(value)}`);
  }

  function localTodayKey() {
    const now = new Date();
    return utils.dateKeyFromDate ? utils.dateKeyFromDate(now) : now.toISOString().slice(0, 10);
  }

  function scheduleDriveSummaryWindow(schedule = {}) {
    const span = getScheduleDateSpanInfo(schedule);
    if (!span.ok) return { show: false, mode: '', endOfWindow: '' };
    const today = localTodayKey();
    const startKey = utils.normalizeText(schedule.startDate);
    const endKey = utils.normalizeText(schedule.endDate);
    const endOfWindow = utils.plusDays ? utils.plusDays(endKey, 7) : endKey;
    if (today >= startKey && today <= endKey) return { show: true, mode: 'Live drive', endOfWindow };
    if (today > endKey && today <= endOfWindow) return { show: true, mode: 'Post-drive week', endOfWindow };
    return { show: false, mode: '', endOfWindow };
  }

  function getDriveSummarySchedule() {
    return getActiveSchedule() || null;
  }

  function scheduleBroadcastUpdateStats(schedule = {}) {
    const placements = Array.isArray(schedule?.placements) ? schedule.placements : [];
    const counted = placements.filter((placement) => {
      if (!placement || placement.isNonPledge) return false;
      if (placementLooksNonSpecific(placement)) return false;
      return Boolean(utils.normalizeText(placement.programTitle || '') || placement.programId);
    });
    const total = counted.length;
    // Do not mark the schedule as checked just because a placement has imported metadata.
    // The green imported state must come from a confirmed imported airing row, not from date/range hydration.
    const loaded = Boolean(state.scheduleAiringHistoryLoaded);
    if (!total) return { total: 0, updated: 0, loading: false, label: '0 of 0 broadcasts updated' };
    if (!loaded) return { total, updated: 0, loading: true, label: 'checking broadcast updates…' };
    const updated = counted.reduce((sum, placement) => {
      return sum + (placementHasRecordedResult(placement, placement.dateKey, placement.startMinutes) ? 1 : 0);
    }, 0);
    return { total, updated, loading: false, label: `${utils.formatCount(updated)} of ${utils.formatCount(total)} broadcasts updated` };
  }

  function dedupeSchedulesForSummary(schedules = []) {
    const byRange = new Map();
    (Array.isArray(schedules) ? schedules : []).forEach((schedule) => {
      const start = utils.normalizeText(schedule?.startDate || schedule?.start_date || '');
      const end = utils.normalizeText(schedule?.endDate || schedule?.end_date || '');
      if (!(start && end)) return;
      const key = `${start}|${end}`;
      const current = byRange.get(key);
      if (!current || scheduleSameRangePreferenceScore(schedule) > scheduleSameRangePreferenceScore(current)) byRange.set(key, schedule);
    });
    return [...byRange.values()];
  }

  function scheduleOverlapsYearToDate(schedule = {}, year = '', todayKey = '') {
    const start = utils.normalizeText(schedule?.startDate || '');
    const end = utils.normalizeText(schedule?.endDate || start || '');
    if (!(start && end && year && todayKey)) return false;
    const yearStart = `${year}-01-01`;
    return end >= yearStart && start <= todayKey;
  }

  function yearToDateScheduleSummary() {
    const todayKey = localTodayKey();
    const year = todayKey.slice(0, 4);
    const schedules = dedupeSchedulesForSummary(state.schedules || [])
      .filter((schedule) => scheduleOverlapsYearToDate(schedule, year, todayKey));
    return schedules.reduce((summary, schedule) => {
      summary.count += 1;
      summary.broadcast += scheduleBroadcastTotal(schedule);
      summary.pledges += schedulePledgesTotal(schedule);
      summary.online += Number(schedule?.onlineDollars || 0) || 0;
      summary.mail += Number(schedule?.mailDollars || 0) || 0;
      summary.nonSpecific += scheduleImportedNonSpecificTotal(schedule);
      summary.total += scheduleGrandTotal(schedule);
      summary.goal += scheduleGoalTotal(schedule);
      return summary;
    }, { year, count: 0, broadcast: 0, pledges: 0, online: 0, mail: 0, nonSpecific: 0, total: 0, goal: 0 });
  }

  function renderHomeDriveSummary() {
    const box = els.homeDriveSummary || document.getElementById('home-drive-summary');
    if (!box) return;
    const schedule = getDriveSummarySchedule();
    if (!schedule) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const windowInfo = scheduleDriveSummaryWindow(schedule);
    const driveTitle = [windowInfo.mode, schedule.title || 'Loaded fundraiser'].filter(Boolean).join(' — ');
    const updateStats = scheduleBroadcastUpdateStats(schedule);
    const goalDifference = scheduleGoalDifference(schedule);
    const values = [
      { label: 'Broadcast $', value: utils.formatMoney(scheduleBroadcastTotal(schedule)) },
      { label: 'Pledges', value: utils.formatCount(schedulePledgesTotal(schedule)) },
      { label: 'Online $', value: utils.formatMoney(Number(schedule.onlineDollars || 0) || 0) },
      { label: 'Mail $', value: mailTrackingState(schedule)===false?'N/A':mailTrackingState(schedule)==null?'Pending':utils.formatMoney(Number(schedule.mailDollars || 0) || 0) },
      { label: 'Non-Specific $', value: utils.formatMoney(scheduleImportedNonSpecificTotal(schedule)) },
      { label: 'Total Raised $', value: utils.formatMoney(scheduleGrandTotal(schedule)) },
      { label: 'Goal', value: utils.formatMoney(scheduleGoalTotal(schedule)) },
      { label: 'Difference', value: utils.formatMoney(goalDifference), tone: goalDifferenceTone(goalDifference) }
    ];
    const ytd = yearToDateScheduleSummary();
    const ytdGoalDifference = ytd.total - ytd.goal;
    const ytdValues = [
      { label: 'YTD Total $', value: utils.formatMoney(ytd.total) },
      { label: 'YTD Broadcast $', value: utils.formatMoney(ytd.broadcast) },
      { label: 'YTD Pledges', value: utils.formatCount(ytd.pledges) },
      { label: 'YTD Online $', value: utils.formatMoney(ytd.online) },
      { label: 'YTD Mail $', value: utils.formatMoney(ytd.mail) },
      { label: 'YTD Goal Diff', value: utils.formatMoney(ytdGoalDifference), tone: goalDifferenceTone(ytdGoalDifference) }
    ];
    const financialOpen = box.querySelector('.snapshot-financial')?.open ?? true;
    const cards = items => items.map(item => `
      <div class="home-drive-summary-card ${item.tone ? 'goal-difference-card goal-difference-'+item.tone : ''}">
        <div class="home-drive-summary-label">${utils.escapeHtml(item.label)}</div>
        <div class="home-drive-summary-value ${item.tone ? 'goal-difference-value goal-difference-'+item.tone : ''}">${utils.escapeHtml(item.value)}</div>
      </div>`).join('');
    const ordered = ['Goal','Total Raised $','Difference','Pledges','Broadcast $','Non-Specific $','Online $','Mail $'].map(label=>values.find(item=>item.label===label)).filter(Boolean);
    box.innerHTML = `
      <details class="snapshot-financial" ${financialOpen ? 'open' : ''}>
        <summary class="snapshot-financial-summary">
          <strong>Financial</strong>
          <span class="snapshot-financial-brief">${utils.escapeHtml(driveTitle)} · ${utils.escapeHtml(utils.formatMoney(scheduleGrandTotal(schedule)))} raised · YTD ${utils.escapeHtml(utils.formatMoney(ytd.total))}</span>
        </summary>
        <div class="home-drive-summary-head">
          <div class="home-drive-summary-title-wrap"><div class="home-drive-summary-title-line">
            <span class="home-drive-summary-title">${utils.escapeHtml(driveTitle)}</span>
            <span class="home-drive-summary-coverage ${updateStats.loading ? 'loading' : ''}">${utils.escapeHtml(updateStats.label)}</span>
          </div></div>
          <div class="home-drive-summary-date">${utils.escapeHtml(utils.formatDate(schedule.startDate))} – ${utils.escapeHtml(utils.formatDate(schedule.endDate))}</div>
        </div>
        <div class="home-drive-summary-grid">${cards(ordered)}</div>
        <div class="home-drive-summary-section-head"><strong>Year to date — ${utils.escapeHtml(ytd.year)}</strong><span>${utils.escapeHtml(utils.formatCount(ytd.count))} fundraiser${ytd.count === 1 ? '' : 's'}</span></div>
        <div class="home-drive-summary-grid home-drive-summary-ytd-grid">${cards([{label:'YTD Goal',value:utils.formatMoney(ytd.goal)},...ytdValues])}</div>
      </details>
    `;
    box.classList.remove('hidden');
  }

  function getScheduleWindow(source = {}) {
    const start = source.dayStartMinutes == null ? -60 : Number(source.dayStartMinutes);
    const end = source.dayEndMinutes == null ? 1560 : Number(source.dayEndMinutes);
    const startMinutes = Math.max(-60, Math.min(1380, Number.isFinite(start) ? start : -60));
    const endMinutes = Math.max(startMinutes+60, Math.min(1560, Number.isFinite(end) ? end : 1560));
    return {startMinutes,endMinutes};
  }

  function scheduleCalendarClock(minutes) {
    const m=((Math.floor(Number(minutes)||0)%1440)+1440)%1440;
    return String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');
  }

  function scheduleCalendarSlot(dateKey, minutes) {
    const offset=Math.floor(Number(minutes)/1440);
    const actualMinutes=((Number(minutes)%1440)+1440)%1440;
    const actualDateKey=utils.plusDays(dateKey,offset);
    return {dateKey:actualDateKey,minutes:actualMinutes,key:actualDateKey+'|'+actualMinutes};
  }

  function placementCalendarDuration(placement = {}) {
    const length = Math.max(1,Number(scheduledPlacementRuntimeMinutes(placement)||placement.lengthMinutes||30));
    return Math.max(constants.DEFAULT_SLOT_MINUTES,Math.ceil(length/constants.DEFAULT_SLOT_MINUTES)*constants.DEFAULT_SLOT_MINUTES);
  }

  function calendarDisplaySegments(record, duration, windowStart=-60,windowEnd=1560) {
    const start=Number(record.startMinutes||0);
    const end=start+Number(duration);
    if (!record.dateKey || !Number.isFinite(start) || !Number.isFinite(end) || end<=start) return [];
    const segments=[];
    for (let offset=Math.floor((start-windowEnd)/1440)+1;offset<=Math.ceil((end-windowStart)/1440)-1;offset++) {
      const localStart=start-offset*1440,localEnd=end-offset*1440;
      const clippedStart=Math.max(windowStart,localStart),clippedEnd=Math.min(windowEnd,localEnd);
      if (clippedEnd<=clippedStart) continue;
      const displayDateKey=utils.plusDays(record.dateKey,offset);
      segments.push({...record,displayDateKey,displayStartMinutes:clippedStart,displayEndMinutes:clippedEnd,
        displayLengthMinutes:clippedEnd-clippedStart,displaySlotKey:displayDateKey+'|'+clippedStart,
        continuesFromPrevious:clippedStart>localStart,continuesBeyondView:clippedEnd<localEnd,
        overlapCopy:offset!==Math.floor(start/1440)});
    }
    return segments;
  }

  function toDisplayPlacement(placement = {}, windowStartMinutes = -60,windowEndMinutes=1560) {
    const lengthMinutes=Math.max(1,Number(scheduledPlacementRuntimeMinutes(placement)||placement.lengthMinutes||30));
    return calendarDisplaySegments({...placement,lengthMinutes},placementCalendarDuration(placement),windowStartMinutes,windowEndMinutes);
  }

  function importedRowDateKey(row = {}) {
    return utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '';
  }

  function importedRowStartMinutes(row = {}) {
    const direct = utils.normalizeText(row.air_time);
    if (direct) {
      const match = direct.match(/^(\d{1,2}):(\d{2})/);
      if (match) return (Number(match[1]) * 60) + Number(match[2]);
    }
    const stamp = row.aired_at ? new Date(row.aired_at) : null;
    if (stamp && !Number.isNaN(stamp.getTime())) return (stamp.getHours() * 60) + stamp.getMinutes();
    return null;
  }

  function importedFundraiserLabel(row = {}) {
    return utils.normalizeText(row.fundraiser_label)
      || ((row.drive_start_date && row.drive_end_date) ? `Imported pledge ${utils.formatDate(row.drive_start_date)} – ${utils.formatDate(row.drive_end_date)}` : '')
      || utils.normalizeText(row.source_file_name)
      || 'Imported fundraiser';
  }

  function importedScheduleKey(row = {}) {
    const startDate = utils.normalizeText(row.drive_start_date);
    const endDate = utils.normalizeText(row.drive_end_date);
    if (startDate || endDate) return ['range', startDate, endDate].join('|').toLowerCase();
    const label = utils.normalizeLookupKey(row.fundraiser_label);
    if (label) return ['label', label].join('|').toLowerCase();
    return ['file', utils.normalizeLookupKey(row.source_file_name)].join('|').toLowerCase();
  }

  function importedNolaCodeKey(value = '') {
    if (typeof utils.nolaCodeKey === 'function') return utils.nolaCodeKey(value);
    return utils.normalizeText(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  }

  function importedSourceIdentityCode(row = {}) {
    const raw = row?.raw_payload && typeof row.raw_payload === 'object' ? row.raw_payload : {};
    return utils.normalizeText(utils.firstNonEmpty(
      row?.source_report_code,
      row?.imported_report_code,
      row?.imported_nola_code,
      raw?.nola_code,
      raw?.nola,
      raw?.program_nola,
      raw?.program_code,
      raw?.episode_code,
      ''
    ) || '');
  }

  function importedSourceIdentity(row = {}) {
    const sourceCodeKey = importedNolaCodeKey(importedSourceIdentityCode(row));
    if (sourceCodeKey) return `source_code:${sourceCodeKey}`;
    const importedTitle = utils.normalizeLookupKey(row.imported_program_title || row.program_title || row.title || row.name || '');
    return importedTitle ? `source_title:${importedTitle}` : '';
  }

  function importedNaturalKey(row = {}) {
    const identity = importedSourceIdentity(row);
    return [
      utils.normalizeLookupKey(row.station || ''),
      identity,
      utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '',
      utils.normalizeText(row.air_time) || ''
    ].join('|').toLowerCase();
  }

  function importedRowFreshnessScore(row = {}) {
    const stamps = [row.imported_at, row.created_at, row.updated_at]
      .map((value) => {
        const date = value ? new Date(value) : null;
        return date && !Number.isNaN(date.getTime()) ? date.getTime() : 0;
      });
    const stampScore = Math.max(0, ...stamps);
    const batchScore = utils.normalizeText(row.import_batch_id || '').split('').reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
    const matchScore = String(row.program_id || row.pledge_program_id || '').trim() ? 1000000 : 0;
    const reportScore = Number(row.source_report_total_dollars || 0) > 0 ? 10000 : 0;
    return stampScore + batchScore + matchScore + reportScore;
  }

  function choosePreferredImportedRow(existing = {}, candidate = {}) {
    const existingScore = importedRowFreshnessScore(existing);
    const candidateScore = importedRowFreshnessScore(candidate);
    if (candidateScore !== existingScore) return candidateScore > existingScore ? candidate : existing;
    return candidate;
  }

  function dedupeImportedRows(rows = []) {
    const byNaturalKey = new Map();
    const ordered = [];
    let collapsed = 0;
    (Array.isArray(rows) ? rows : []).forEach((row) => {
      const naturalKey = importedNaturalKey(row);
      const key = naturalKey || String(row?.row_hash || utils.makeId('importrow'));
      if (!byNaturalKey.has(key)) {
        byNaturalKey.set(key, row);
        ordered.push(key);
        return;
      }
      collapsed += 1;
      byNaturalKey.set(key, choosePreferredImportedRow(byNaturalKey.get(key), row));
    });
    return {
      rows: ordered.map((key) => byNaturalKey.get(key)).filter(Boolean),
      collapsed
    };
  }

  const IMPORTED_FUNDRAISER_CLUSTER_GAP_DAYS = 14;
  const IMPORTED_RANGE_SUSPICIOUS_SPAN_DAYS = 45;

  function dateKeyToDate(dateKey = '') {
    if (!dateKey) return null;
    const stamp = new Date(`${dateKey}T12:00:00`);
    return Number.isNaN(stamp.getTime()) ? null : stamp;
  }

  function daysBetweenDateKeys(a = '', b = '') {
    const da = dateKeyToDate(a);
    const db = dateKeyToDate(b);
    if (!da || !db) return null;
    return Math.round((db.getTime() - da.getTime()) / 86400000);
  }

  function dateKeyYear(dateKey = '') {
    const match = utils.normalizeText(dateKey || '').match(/^(\d{4})-/);
    return match ? match[1] : '';
  }

  function dateRangeSpansCalendarYears(startDate = '', endDate = '') {
    const startYear = dateKeyYear(startDate);
    const endYear = dateKeyYear(endDate || startDate);
    return Boolean(startYear && endYear && startYear !== endYear);
  }

  function dateRangeSpanDays(startDate = '', endDate = '') {
    const span = daysBetweenDateKeys(startDate, endDate || startDate);
    return Number.isFinite(span) ? Math.max(1, span + 1) : 1;
  }

  function scheduleAndGroupShareCalendarYear(schedule = {}, group = {}) {
    const groupStart = utils.normalizeText(group?.startDate || '');
    const groupEnd = utils.normalizeText(group?.endDate || groupStart);
    const scheduleStart = utils.normalizeText(schedule?.startDate || '');
    const scheduleEnd = utils.normalizeText(schedule?.endDate || scheduleStart);
    if (dateRangeSpansCalendarYears(groupStart, groupEnd) || dateRangeSpansCalendarYears(scheduleStart, scheduleEnd)) return false;
    const groupYear = dateKeyYear(groupStart) || dateKeyYear(groupEnd);
    const scheduleYear = dateKeyYear(scheduleStart) || dateKeyYear(scheduleEnd);
    return Boolean(groupYear && scheduleYear && groupYear === scheduleYear);
  }

  function labelIsSpecificFundraiser(label = '') {
    const clean = utils.normalizeText(label);
    if (!clean) return false;
    const key = utils.normalizeLookupKey(clean);
    if (!key) return false;
    if (key.startsWith('imported pledge ')) return false;
    if (key === 'imported fundraiser') return false;
    if (key.endsWith('.csv') || key.endsWith('.xlsx') || key.endsWith('.xls')) return false;
    return true;
  }

  function chooseImportedGroupSeed(row = {}) {
    const label = utils.normalizeText(row.fundraiser_label);
    if (labelIsSpecificFundraiser(label)) return ['label', utils.normalizeLookupKey(label)].join('|').toLowerCase();
    const sourceFile = utils.normalizeLookupKey(row.source_file_name);
    if (sourceFile) return ['file', sourceFile].join('|').toLowerCase();
    return importedScheduleKey(row);
  }

  function formatClusterTitle(group = {}) {
    const specificLabel = utils.normalizeText(group.rows?.find((entry) => labelIsSpecificFundraiser(entry.row?.fundraiser_label))?.row?.fundraiser_label || '');
    if (specificLabel) return specificLabel;
    const start = utils.normalizeText(group.startDate);
    const end = utils.normalizeText(group.endDate);
    if (start && end && start !== end) return `Imported pledge ${utils.formatDate(start)} – ${utils.formatDate(end)}`;
    if (start) return `Imported pledge ${utils.formatDate(start)}`;
    return utils.normalizeText(group.rows?.[0]?.row?.source_file_name) || 'Imported fundraiser';
  }

  function finalizeImportedCluster(seedKey, rows = []) {
    const validRows = rows.filter(Boolean).sort((a, b) => {
      const dateA = utils.normalizeText(a.dateKey || '');
      const dateB = utils.normalizeText(b.dateKey || '');
      if (dateA !== dateB) return dateA.localeCompare(dateB);
      return (Number(a.startMinutes) || 0) - (Number(b.startMinutes) || 0);
    });
    const startDate = validRows[0]?.dateKey || '';
    const endDate = validRows[validRows.length - 1]?.dateKey || startDate;
    const rowsHaveSpecificLabel = validRows.some((entry) => labelIsSpecificFundraiser(entry.row?.fundraiser_label));
    const identityKey = rowsHaveSpecificLabel
      ? ['cluster', seedKey].join('|').toLowerCase()
      : ['cluster', seedKey, startDate, endDate].join('|').toLowerCase();
    const spanDays = dateRangeSpanDays(startDate, endDate);
    const group = {
      rows: validRows,
      key: identityKey,
      startDate,
      endDate,
      spanDays,
      spansCalendarYears: dateRangeSpansCalendarYears(startDate, endDate),
      suspiciousSpan: spanDays > IMPORTED_RANGE_SUSPICIOUS_SPAN_DAYS,
      title: ''
    };
    group.title = formatClusterTitle(group);
    return group;
  }

  function importedClusterSeedForPreparedRow(prepared = {}) {
    const label = utils.normalizeText(prepared?.row?.fundraiser_label || '');
    if (labelIsSpecificFundraiser(label)) return ['label', utils.normalizeLookupKey(label)].join('|').toLowerCase();
    // Imported pledge labels and source filenames are not fundraiser identities.
    // They are clues. Actual airing date continuity determines the fundraiser period.
    return 'auto|imported-airing-date-cluster';
  }

  function buildImportedFundraiserGroups(preparedRows = []) {
    const seeded = new Map();
    (Array.isArray(preparedRows) ? preparedRows : []).forEach((prepared) => {
      const seedKey = importedClusterSeedForPreparedRow(prepared);
      if (!seeded.has(seedKey)) seeded.set(seedKey, []);
      seeded.get(seedKey).push(prepared);
    });
    const groups = [];
    seeded.forEach((items, seedKey) => {
      const sorted = [...items].sort((a, b) => {
        const dateA = utils.normalizeText(a.dateKey || '');
        const dateB = utils.normalizeText(b.dateKey || '');
        if (dateA !== dateB) return dateA.localeCompare(dateB);
        return (Number(a.startMinutes) || 0) - (Number(b.startMinutes) || 0);
      });
      if (!sorted.length) return;
      let cluster = [sorted[0]];
      for (let index = 1; index < sorted.length; index += 1) {
        const current = sorted[index];
        const previous = sorted[index - 1];
        const gapDays = daysBetweenDateKeys(previous.dateKey, current.dateKey);
        const crossesCalendarYear = Boolean(dateKeyYear(previous.dateKey) && dateKeyYear(current.dateKey) && dateKeyYear(previous.dateKey) !== dateKeyYear(current.dateKey));
        if (crossesCalendarYear || (Number.isFinite(gapDays) && gapDays > IMPORTED_FUNDRAISER_CLUSTER_GAP_DAYS)) {
          groups.push(finalizeImportedCluster(seedKey, cluster));
          cluster = [current];
          continue;
        }
        cluster.push(current);
      }
      if (cluster.length) groups.push(finalizeImportedCluster(seedKey, cluster));
    });
    return groups.sort((a, b) => {
      const dateA = utils.normalizeText(a.startDate || '');
      const dateB = utils.normalizeText(b.startDate || '');
      return dateA.localeCompare(dateB);
    });
  }

  function scheduleIdentityKey(schedule = {}) {
    const importedKey = utils.normalizeText(schedule?.meta?.importedFundraiserKey)
      || utils.normalizeText(schedule?.placements?.find((placement) => placement?.importedFromReport && placement?.importedFundraiserKey)?.importedFundraiserKey);
    if (importedKey) return `imported|${importedKey}`.toLowerCase();
    return [
      utils.normalizeText(schedule.title),
      utils.normalizeText(schedule.startDate),
      utils.normalizeText(schedule.endDate)
    ].join('|').toLowerCase();
  }

  function scheduleImportedFileKeys(schedule = {}) {
    return new Set((schedule?.placements || [])
      .filter((placement) => placement?.importedFromReport)
      .map((placement) => utils.normalizeLookupKey(placement?.sourceName || ''))
      .filter(Boolean));
  }

  function groupImportedFileKeys(group = {}) {
    return new Set((group?.rows || [])
      .map((entry) => utils.normalizeLookupKey(entry?.row?.source_file_name || ''))
      .filter(Boolean));
  }

  function scheduleHasManualOrUserContent(schedule = {}) {
    if (scheduleManualMoneyTotal(schedule) > 0) return true;
    if (schedule?.meta?.fundraisingWindowPlanning === true) return true;
    if (normalizedFundraisingWindows(schedule).length) return true;
    return (Array.isArray(schedule?.placements) ? schedule.placements : []).some((placement) => {
      if (placement?.importedFromReport) return false;
      // Non-pledge/internal markers and Fundraising Windows are user-authored schedule content; do not auto-delete a calendar holding them.
      return true;
    });
  }

  function scheduleCanAutoMergeIntoImportedGroup(schedule = {}, group = {}, groupFileKeys = new Set(), targetId = '') {
    const scheduleId = utils.normalizeText(schedule?.id || '');
    if (targetId && scheduleId === utils.normalizeText(targetId)) return false;
    if (!scheduleLooksAutoImported(schedule)) return false;
    if (scheduleHasManualOrUserContent(schedule)) return false;
    const start = utils.normalizeText(schedule?.startDate || '');
    const end = utils.normalizeText(schedule?.endDate || '');
    if (!datesOverlap(start, end, group.startDate, group.endDate)) return false;
    if (!scheduleAndGroupShareCalendarYear(schedule, group)) return false;
    const itemFileKeys = scheduleImportedFileKeys(schedule);
    if (itemFileKeys.size && groupFileKeys.size && [...itemFileKeys].some((key) => groupFileKeys.has(key))) return true;
    const titleKey = utils.normalizeLookupKey(schedule?.title || '');
    if (titleKey.startsWith('imported pledge')) return true;
    return Boolean(schedule?.meta?.importedFromReports || utils.normalizeText(schedule?.meta?.importedFundraiserKey || ''));
  }

  function findMergeableDuplicateSchedulesForImportedGroup(targetSchedule = {}, group = {}, groupFileKeys = new Set()) {
    return (state.schedules || []).filter((item) => scheduleCanAutoMergeIntoImportedGroup(item, group, groupFileKeys, targetSchedule?.id));
  }

  function mergeImportedSchedulePlacements(targetSchedule = {}, duplicateSchedule = {}, groupKey = '') {
    const placements = Array.isArray(duplicateSchedule?.placements) ? duplicateSchedule.placements : [];
    placements.forEach((placement) => {
      if (!placement?.importedFromReport) return;
      targetSchedule.placements = Array.isArray(targetSchedule.placements) ? targetSchedule.placements : [];
      targetSchedule.placements.push({
        ...placement,
        importedFundraiserKey: utils.normalizeText(groupKey || placement.importedFundraiserKey || '')
      });
    });
  }

  function datesOverlap(startA = '', endA = '', startB = '', endB = '') {
    if (!(startA && endA && startB && endB)) return false;
    return !(endA < startB || endB < startA);
  }

  function findBestSameRangeScheduleForImportedGroup(group = {}) {
    const candidates = (state.schedules || []).filter((item) => {
      return utils.normalizeText(item?.startDate) === utils.normalizeText(group?.startDate)
        && utils.normalizeText(item?.endDate) === utils.normalizeText(group?.endDate);
    });
    if (!candidates.length) return null;
    return [...candidates].sort((a, b) => scheduleSameRangePreferenceScore(b) - scheduleSameRangePreferenceScore(a))[0] || null;
  }


  function scheduleContainsImportedGroup(schedule = {}, group = {}) {
  const scheduleStart = utils.normalizeText(schedule?.startDate || '');
  const scheduleEnd = utils.normalizeText(schedule?.endDate || scheduleStart);
  const groupStart = utils.normalizeText(group?.startDate || '');
  const groupEnd = utils.normalizeText(group?.endDate || groupStart);
  if (!(scheduleStart && scheduleEnd && groupStart && groupEnd)) return false;
  if (scheduleStart > groupStart || scheduleEnd < groupEnd) return false;
  return scheduleAndGroupShareCalendarYear(schedule, group);
}

function findBestContainingScheduleForImportedGroup(group = {}) {
  const candidates = (state.schedules || []).filter((item) => {
    if (!scheduleContainsImportedGroup(item, group)) return false;
    return !scheduleLooksAutoImported(item) || scheduleHasManualOrUserContent(item);
  });
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const aExact = utils.normalizeText(a?.startDate) === utils.normalizeText(group?.startDate)
      && utils.normalizeText(a?.endDate) === utils.normalizeText(group?.endDate);
    const bExact = utils.normalizeText(b?.startDate) === utils.normalizeText(group?.startDate)
      && utils.normalizeText(b?.endDate) === utils.normalizeText(group?.endDate);
    if (aExact !== bExact) return aExact ? -1 : 1;
    const aSpan = dateRangeSpanDays(utils.normalizeText(a?.startDate), utils.normalizeText(a?.endDate));
    const bSpan = dateRangeSpanDays(utils.normalizeText(b?.startDate), utils.normalizeText(b?.endDate));
    if (aSpan !== bSpan) return aSpan - bSpan;
    return scheduleSameRangePreferenceScore(b) - scheduleSameRangePreferenceScore(a);
  })[0] || null;
}

function findExistingScheduleForImportedGroup(group = {}, groupFileKeys = groupImportedFileKeys(group)) {
  const identity = `imported|${group.key}`.toLowerCase();
  let schedule = findBestContainingScheduleForImportedGroup(group);
  if (!schedule) schedule = state.schedules.find((item) => scheduleIdentityKey(item) === identity) || null;
  if (!schedule) {
    schedule = state.schedules.find((item) => {
      const importedPlacement = (item.placements || []).find((placement) => placement?.importedFromReport && utils.normalizeText(placement?.importedFundraiserKey) === utils.normalizeText(group.key));
      return Boolean(importedPlacement);
    }) || null;
  }
  if (!schedule) schedule = findBestSameRangeScheduleForImportedGroup(group);
  if (!schedule) {
    schedule = state.schedules.find((item) => {
      const sameRange = utils.normalizeText(item.startDate) === group.startDate && utils.normalizeText(item.endDate) === group.endDate;
      const hasImportedPlacements = (item.placements || []).some((placement) => placement.importedFromReport);
      return sameRange && hasImportedPlacements;
    }) || null;
  }
  if (!schedule) {
    schedule = state.schedules.find((item) => {
      const hasImportedPlacements = (item.placements || []).some((placement) => placement.importedFromReport);
      if (!hasImportedPlacements) return false;
      if (!datesOverlap(utils.normalizeText(item.startDate), utils.normalizeText(item.endDate), group.startDate, group.endDate)) return false;
      if (!scheduleAndGroupShareCalendarYear(item, group)) return false;
      const itemFileKeys = scheduleImportedFileKeys(item);
      if (!itemFileKeys.size || !groupFileKeys.size) return false;
      return [...groupFileKeys].some((key) => itemFileKeys.has(key));
    }) || null;
  }
  return schedule;
}


  function prepareImportedScheduleRows(rows = []) {
    const deduped = dedupeImportedRows(Array.isArray(rows) ? rows : []);
    const sourceRows = deduped.rows;
    const diagnostics = {
      inputRows: Array.isArray(rows) ? rows.length : 0,
      collapsedDuplicateImports: deduped.collapsed,
      eligibleRows: 0,
      noLibraryMatch: 0,
      badDate: 0,
      badTime: 0,
      suspiciousSpanGroups: 0,
      suspiciousSpanRows: 0,
      droppedRows: []
    };
    const groupedRows = sourceRows.map((row) => ({
      row,
      sourceRow: importedRowIsNonSpecific(row) ? null : findProgramRowForImportedAiring(row),
      dateKey: importedRowDateKey(row) || utils.normalizeText(row.drive_start_date || row.drive_end_date || ''),
      startMinutes: Number.isFinite(importedRowStartMinutes(row)) ? importedRowStartMinutes(row) : 0,
      isNonSpecific: importedRowIsNonSpecific(row)
    })).filter((entry) => entry.dateKey);
    groupedRows.forEach((entry) => {
      if (entry.isNonSpecific) return;
      const reasons = [];
      if (!canBuildImportedPlacement(entry)) reasons.push('no_library_match');
      if (!entry.dateKey) reasons.push('bad_date');
      if (!Number.isFinite(importedRowStartMinutes(entry.row))) reasons.push('bad_time');
      if (reasons.length) {
        if (reasons.includes('no_library_match')) diagnostics.noLibraryMatch += 1;
        if (reasons.includes('bad_date')) diagnostics.badDate += 1;
        if (reasons.includes('bad_time')) diagnostics.badTime += 1;
        if (diagnostics.droppedRows.length < 12) diagnostics.droppedRows.push({
          title: utils.normalizeText(entry.row.program_title || entry.row.title || 'Unknown title') || 'Unknown title',
          sourceFile: utils.normalizeText(entry.row.source_file_name || ''),
          airDate: utils.normalizeText(entry.row.air_date || entry.row.drive_start_date || ''),
          airTime: utils.normalizeText(entry.row.air_time || ''),
          reasons
        });
        return;
      }
      diagnostics.eligibleRows += 1;
    });
    const preparedRows = groupedRows.filter((entry) => !entry.isNonSpecific && canBuildImportedPlacement(entry) && entry.dateKey && Number.isFinite(importedRowStartMinutes(entry.row))).map((entry) => ({
      ...entry,
      startMinutes: importedRowStartMinutes(entry.row)
    }));
    const skippedRows = Math.max(0, sourceRows.length - preparedRows.length - groupedRows.filter((entry) => entry.isNonSpecific).length);
    const groups = buildImportedFundraiserGroups(groupedRows);
    diagnostics.clusteredFundraisers = groups.length;
    return { sourceRows, groupedRows, preparedRows, skippedRows, groups, diagnostics };
  }

  function analyzeImportedScheduleRepairs(rows = []) {
    const prepared = prepareImportedScheduleRows(rows);
    let mergeableSchedules = 0;
    let missingSchedules = 0;
    let existingImportedSchedules = 0;
    let renameCandidates = 0;
    const groupSummaries = [];
    (prepared.groups || []).forEach((group) => {
      const groupFileKeys = groupImportedFileKeys(group);
      const schedule = findExistingScheduleForImportedGroup(group, groupFileKeys);
      const duplicates = schedule ? findMergeableDuplicateSchedulesForImportedGroup(schedule, group, groupFileKeys) : [];
      mergeableSchedules += duplicates.length;
      if (!schedule) missingSchedules += 1;
      if (schedule) existingImportedSchedules += 1;
      if (schedule && scheduleLooksAutoImported(schedule) && utils.normalizeText(schedule.title) !== utils.normalizeText(group.title)) renameCandidates += 1;
      groupSummaries.push({
        key: group.key,
        title: group.title,
        startDate: group.startDate,
        endDate: group.endDate,
        rowCount: group.rows?.length || 0,
        spanDays: group.spanDays || dateRangeSpanDays(group.startDate, group.endDate),
        suspiciousSpan: Boolean(group.suspiciousSpan),
        spansCalendarYears: Boolean(group.spansCalendarYears),
        scheduleId: schedule?.id || '',
        scheduleTitle: schedule?.title || '',
        duplicateIds: duplicates.map((item) => item.id).filter(Boolean)
      });
    });
    return {
      ...prepared,
      groupSummaries,
      mergeableSchedules,
      missingSchedules,
      existingImportedSchedules,
      renameCandidates,
      refreshableGroups: prepared.groups.length,
      rebuildableGroups: prepared.groups.length
    };
  }


  function getProgramLookupCache() {
    const rawRows = Array.isArray(state.rawRows) ? state.rawRows : [];
    const baseRows = Array.isArray(state.baseRows) ? state.baseRows : [];
    const nonPledgeRows = Array.isArray(state.nonPledgeRows) ? state.nonPledgeRows : [];
    const cacheKeySource = `${rawRows.length}|${baseRows.length}|${nonPledgeRows.length}`;
    if (cachedProgramLookup && cachedProgramLookupRows
      && cachedProgramLookupRows.key === cacheKeySource
      && cachedProgramLookupRows.raw === rawRows
      && cachedProgramLookupRows.base === baseRows
      && cachedProgramLookupRows.nonPledge === nonPledgeRows) return cachedProgramLookup;
    const byProgramId = new Map();
    const byLookupId = new Map();
    const byNola = new Map();
    const byTitle = new Map();
    [...rawRows, ...baseRows, ...nonPledgeRows].forEach((item) => {
      const programId = String(derive.programId(item) || '').trim();
      if (programId && !byProgramId.has(programId)) byProgramId.set(programId, item);
      const lookupId = scheduleRowLookupId(item);
      if (lookupId && !byLookupId.has(lookupId)) byLookupId.set(lookupId, item);
      const nolaKey = utils.normalizeLookupKey(derive.nola(item));
      if (nolaKey && !byNola.has(nolaKey)) byNola.set(nolaKey, item);
      const titleKey = utils.normalizeLookupKey(derive.title(item));
      if (titleKey && !byTitle.has(titleKey)) byTitle.set(titleKey, item);
    });
    cachedProgramLookupRows = { raw: rawRows, base: baseRows, nonPledge: nonPledgeRows, key: cacheKeySource };
    cachedProgramLookup = { byProgramId, byLookupId, byNola, byTitle };
    return cachedProgramLookup;
  }

  function findProgramRowForImportedAiring(row = {}) {
    const lookup = getProgramLookupCache();
    if (/^(manual_unlinked|approved_unlinked|unmatched_nola|unmatched|suggested_title)$/.test(String(row.match_method||'')) && !row.program_id && !row.pledge_program_id && !row.manual_match_program_id) return null;
    const candidateIds = [
      row.pledge_program_id,
      row.program_id,
      row.manual_match_program_id,
      row.pending_manual_match_program_id,
      row.pending_link_program_id
    ].map((value) => String(value || '').trim()).filter(Boolean);
    for (const programId of candidateIds) {
      if (programId && lookup.byProgramId.has(programId)) return lookup.byProgramId.get(programId);
    }
    const wantedNola = importedNolaCodeKey(utils.firstNonEmpty(row.nola_code, row.nola, row.program_nola, ''));
    if (wantedNola && lookup.byNola.has(wantedNola)) return lookup.byNola.get(wantedNola);
    const titleCandidates = [row.matched_library_title, row.program_title, row.imported_program_title, row.title, row.name]
      .map((value) => utils.normalizeLookupKey(value))
      .filter(Boolean);
    for (const wantedTitle of titleCandidates) {
      if (wantedTitle && lookup.byTitle.has(wantedTitle)) return lookup.byTitle.get(wantedTitle);
    }
    return null;
  }

  function importedPlacementTitle(row = {}, sourceRow = null) {
    return utils.normalizeText(
      derive.title(sourceRow)
      || utils.firstNonEmpty(row.matched_library_title, row.program_title, row.imported_program_title, row.title, row.name, '')
    );
  }

  function importedPlacementLookupId(row = {}, sourceRow = null) {
    const direct = String(derive.programId(sourceRow) || utils.firstNonEmpty(row.pledge_program_id, row.program_id, '') || '').trim();
    if (direct) return direct;
    const titleKey = utils.normalizeLookupKey(importedPlacementTitle(row, sourceRow));
    const nolaKey = utils.normalizeLookupKey(utils.firstNonEmpty(row.nola_code, row.nola, row.program_nola, ''));
    if (!(titleKey || nolaKey)) return '';
    return `lookup:${titleKey}|${nolaKey}`;
  }

  function canBuildImportedPlacement(prepared = {}) {
    const row = prepared?.row || prepared || {};
    const sourceRow = prepared?.sourceRow || findProgramRowForImportedAiring(row);
    return Boolean(importedPlacementTitle(row, sourceRow));
  }

  function resolveImportedPlacementLength(row = {}, sourceRow = null) {
    const importedMinutes = Number(row.program_minutes);
    const runtimeMinutes = Number(derive.runtimeMinutes(sourceRow));
    const bucketMinutes = Number(derive.lengthBucket(sourceRow));
    let lengthMinutes = Number.isFinite(runtimeMinutes) && runtimeMinutes > 0
      ? runtimeMinutes
      : (Number.isFinite(importedMinutes) && importedMinutes > 0
        ? importedMinutes
        : (Number.isFinite(bucketMinutes) && bucketMinutes > 0 ? bucketMinutes : 30));
    const correctedFromLibrary = Number.isFinite(runtimeMinutes) && runtimeMinutes > 0 && Number.isFinite(importedMinutes) && importedMinutes > 0 && importedMinutes !== runtimeMinutes;
    return {
      lengthMinutes: Math.max(1, Math.round(lengthMinutes || 30)),
      correctedFromLibrary
    };
  }

  function buildPlacementFromImportedAiring(source = {}) {
    const prepared = source && source.row ? source : null;
    const row = prepared?.row || source;
    const sourceRow = prepared?.sourceRow || findProgramRowForImportedAiring(row);
    const dateKey = prepared?.dateKey || importedRowDateKey(row);
    const startMinutes = Number.isFinite(prepared?.startMinutes) ? prepared.startMinutes : importedRowStartMinutes(row);
    const programTitle = importedPlacementTitle(row, sourceRow);
    if (!programTitle || !dateKey || !Number.isFinite(startMinutes)) return null;
    const { lengthMinutes, correctedFromLibrary } = resolveImportedPlacementLength(row, sourceRow);
    const endMinutes = startMinutes + Math.max(constants.DEFAULT_SLOT_MINUTES, Math.ceil(lengthMinutes / constants.DEFAULT_SLOT_MINUTES) * constants.DEFAULT_SLOT_MINUTES);
    const resolvedProgramId = importedPlacementLookupId(row, sourceRow);
    return {
      id: utils.makeId('place'),
      programId: resolvedProgramId,
      programTitle,
      lengthMinutes,
      durationCorrectedFromLibrary: correctedFromLibrary,
      dateKey,
      startMinutes,
      endMinutes,
      startSlotKey: `${dateKey}|${startMinutes}`,
      breakMode: '',
      breakModeSource: '',
      liveBreakFlag: false,
      liveBreakNotes: '',
      isNonPledge: false,
      sourceName: row.source_file_name || '',
      sourceLabel: sourceRow ? 'Imported report' : 'Imported report (title-only)',
      breakInfoComplete: false,
      transferredToStation: false,
      importedFromReport: true,
      manualResultRecorded: false,
      manualBroadcastDollars: 0,
      manualPledgeCount: 0,
      manualResultUpdatedAt: '',
      importedBroadcastDollars: Number(row.dollars || 0) || 0,
      sourceAiringHash: row.row_hash || '',
      sourceImportBatchId: row.import_batch_id || '',
      importedFundraiserKey: importedScheduleKey(row),
      fundraiserLabel: importedFundraiserLabel(row),
      importMatchMethod: utils.normalizeText(row.match_method || ''),
      importMatchReason: utils.normalizeText(row.match_reason || ''),
      titleMismatchFlag: Boolean(row.title_mismatch_flag),
      nolaCode: utils.firstNonEmpty(row.nola_code, row.nola, row.program_nola, '') || ''
    };
  }

  function importedPlacementLooksLikeRow(placement = {}, prepared = {}) {
    const row = prepared?.row || prepared || {};
    const sourceRow = prepared?.sourceRow || findProgramRowForImportedAiring(row);
    if (!placement || !row) return false;
    const wantedHash = String(row?.row_hash || '').trim();
    if (wantedHash && String(placement?.sourceAiringHash || '').trim() === wantedHash) return true;
    const wantedDate = prepared?.dateKey || importedRowDateKey(row);
    const wantedStart = Number.isFinite(prepared?.startMinutes) ? prepared.startMinutes : importedRowStartMinutes(row);
    if (!wantedDate || !Number.isFinite(wantedStart)) return false;
    if (utils.normalizeText(placement?.dateKey) !== utils.normalizeText(wantedDate)) return false;
    if (Number(placement?.startMinutes ?? NaN) !== Number(wantedStart)) return false;
    const placementId = String(placement?.programId || '').trim();
    const wantedProgramId = importedPlacementLookupId(row, sourceRow);
    if (placementId && wantedProgramId && placementId === wantedProgramId) return true;
    const wantedTitleKey = utils.normalizeLookupKey(importedPlacementTitle(row, sourceRow));
    const placementTitleKey = utils.normalizeLookupKey(placement?.programTitle || '');
    if (wantedTitleKey && placementTitleKey && wantedTitleKey === placementTitleKey) return true;
    const wantedNola = utils.normalizeLookupKey(utils.firstNonEmpty(row?.nola_code, row?.nola, row?.program_nola, ''));
    const placementNola = utils.normalizeLookupKey(utils.firstNonEmpty(placement?.nolaCode, placement?.nola, ''));
    return Boolean(wantedNola && placementNola && wantedNola === placementNola);
  }

  function reconcileImportedScheduleCoverage(schedule = {}, preparedRows = [], groupKey = '') {
    const placements = Array.isArray(schedule?.placements) ? schedule.placements : [];
    let restoredPlacements = 0;
    let reboundPlacements = 0;
    let unresolvedCollisions = 0;
    (Array.isArray(preparedRows) ? preparedRows : []).forEach((prepared) => {
      const placement = buildPlacementFromImportedAiring(prepared);
      if (!placement) return;
      const wantedHash = String(placement?.sourceAiringHash || '').trim();
      if (wantedHash && placements.some((item) => String(item?.sourceAiringHash || '').trim() === wantedHash)) return;
      const legacyIndex = placements.findIndex((item) => importedPlacementLooksLikeRow(item, prepared));
      if (legacyIndex >= 0) {
        const existing = placements[legacyIndex] || {};
        placements[legacyIndex] = {
          ...existing,
          ...placement,
          id: existing.id || placement.id,
          breakMode: canonicalScheduleBreakMode(existing),
          breakModeSource: breakModeSourceValue(existing),
          liveBreakFlag: hasLiveBreakFlag(existing),
          liveBreakNotes: hasLiveBreakFlag(existing) ? (existing.liveBreakNotes || '') : '',
          isNonPledge: Boolean(existing.isNonPledge),
          breakInfoComplete: Boolean(existing.breakInfoComplete),
          transferredToStation: Boolean(existing.transferredToStation),
          importedBroadcastDollars: Number(placement.importedBroadcastDollars || 0) || 0,
          importedFundraiserKey: utils.normalizeText(groupKey || placement.importedFundraiserKey || ''),
          sourceAiringHash: placement.sourceAiringHash || existing.sourceAiringHash || ''
        };
        reboundPlacements += 1;
        return;
      }
      const slotCollisionIndex = placements.findIndex((item) => {
        if (!item?.importedFromReport) return false;
        return utils.normalizeText(item?.dateKey) === utils.normalizeText(placement?.dateKey)
          && Number(item?.startMinutes ?? NaN) === Number(placement?.startMinutes ?? NaN);
      });
      if (slotCollisionIndex >= 0) {
        const existing = placements[slotCollisionIndex] || {};
        const existingHash = String(existing?.sourceAiringHash || '').trim();
        const sameTitle = utils.normalizeLookupKey(existing?.programTitle || '') === utils.normalizeLookupKey(placement?.programTitle || '');
        const existingImportedKey = utils.normalizeText(existing?.importedFundraiserKey || '');
        const wantedImportedKey = utils.normalizeText(groupKey || placement?.importedFundraiserKey || '');
        if (!existingHash || sameTitle || (existingImportedKey && wantedImportedKey && existingImportedKey !== wantedImportedKey)) {
          placements[slotCollisionIndex] = {
            ...existing,
            ...placement,
            id: existing.id || placement.id,
            breakMode: canonicalScheduleBreakMode(existing),
            breakModeSource: breakModeSourceValue(existing),
            liveBreakFlag: hasLiveBreakFlag(existing),
            liveBreakNotes: hasLiveBreakFlag(existing) ? (existing.liveBreakNotes || '') : '',
            isNonPledge: Boolean(existing.isNonPledge),
            transferredToStation: Boolean(existing.transferredToStation),
            importedBroadcastDollars: Number(placement.importedBroadcastDollars || 0) || 0,
            importedFundraiserKey: wantedImportedKey || existingImportedKey,
            sourceAiringHash: placement.sourceAiringHash || existing.sourceAiringHash || ''
          };
          reboundPlacements += 1;
          return;
        }
        unresolvedCollisions += 1;
        return;
      }
      placements.push(placement);
      restoredPlacements += 1;
    });
    schedule.placements = placements;
    return { restoredPlacements, reboundPlacements, unresolvedCollisions };
  }

  function scheduledPlacementMatchesImported(existing = {}, incoming = {}) {
    if (!existing || !incoming) return false;
    const existingHash = String(existing?.sourceAiringHash || '').trim();
    const incomingHash = String(incoming?.sourceAiringHash || '').trim();
    if (existingHash && incomingHash && existingHash === incomingHash) return true;
    const existingId = String(existing?.programId || '').trim();
    const incomingId = String(incoming?.programId || '').trim();
    if (existingId && incomingId && existingId === incomingId) return true;
    const existingTitle = utils.normalizeLookupKey(existing?.programTitle || '');
    const incomingTitle = utils.normalizeLookupKey(incoming?.programTitle || '');
    if (existingTitle && incomingTitle && existingTitle === incomingTitle) return true;
    const existingNola = importedNolaCodeKey(utils.firstNonEmpty(existing?.nolaCode, existing?.nola, ''));
    const incomingNola = importedNolaCodeKey(utils.firstNonEmpty(incoming?.nolaCode, incoming?.nola, ''));
    return Boolean(existingNola && incomingNola && existingNola === incomingNola);
  }

  function importedScheduleConflict(schedule = {}, placement = {}) {
    if (!schedule || !placement?.dateKey || !Number.isFinite(Number(placement?.startMinutes))) return null;
    const slotKey = `${placement.dateKey}|${Number(placement.startMinutes)}`;
    const existing = findPlacementForSlot(schedule, slotKey);
    if (!existing || scheduledPlacementMatchesImported(existing, placement)) return null;
    return {
      scheduleId: schedule.id || '',
      scheduleTitle: schedule.title || '',
      dateKey: placement.dateKey,
      startMinutes: Number(placement.startMinutes),
      scheduledTitle: existing.programTitle || 'Scheduled block',
      importedTitle: placement.programTitle || 'Imported report title',
      existingPlacementId: existing.id || '',
      importedRowHash: placement.sourceAiringHash || ''
    };
  }

  function analyzeImportedScheduleConflicts(rows = []) {
    const prepared = prepareImportedScheduleRows(rows);
    const conflicts = [];
    (prepared.groups || []).forEach((group) => {
      if (group?.spansCalendarYears || group?.suspiciousSpan) return;
      const schedule = findExistingScheduleForImportedGroup(group, groupImportedFileKeys(group));
      if (!schedule) return;
      (group.rows || []).forEach((entry) => {
        if (entry?.isNonSpecific || !canBuildImportedPlacement(entry) || !entry?.dateKey || !Number.isFinite(importedRowStartMinutes(entry.row))) return;
        const placement = buildPlacementFromImportedAiring({ ...entry, startMinutes: importedRowStartMinutes(entry.row) });
        const conflict = importedScheduleConflict(schedule, placement);
        if (conflict) conflicts.push(conflict);
      });
    });
    const seen = new Set();
    return conflicts.filter((item) => {
      const key = `${item.scheduleId}|${item.dateKey}|${item.startMinutes}|${utils.normalizeLookupKey(item.scheduledTitle)}|${utils.normalizeLookupKey(item.importedTitle)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function importedScheduleConflictPrompt(conflicts = []) {
    const preview = (Array.isArray(conflicts) ? conflicts : []).slice(0, 6).map((item) => {
      return `${formatScheduleDay(item.dateKey)} ${utils.minutesToLabel(item.startMinutes)}: schedule has “${item.scheduledTitle}”; report says “${item.importedTitle}”`;
    });
    const more = conflicts.length > preview.length ? `\n…and ${conflicts.length - preview.length} more conflict${conflicts.length - preview.length === 1 ? '' : 's'}.` : '';
    return [
      "What you just imported doesn't appear to match what's in the schedule.",
      '',
      ...preview,
      more,
      '',
      'No scheduled program will be deleted or replaced automatically.',
      '',
      'Click OK to keep the existing schedule and add only non-conflicting imported placements.',
      'Click Cancel to make NO schedule changes from this import so you can review the calendar first.'
    ].filter((line) => line !== '').join('\n');
  }

  function mergeImportedRowsIntoSchedules(rows = [], { activateFirst = true, dirtySchedules = [], allowDuplicateMerges = false, allowCreateMissing = true, allowRefreshPlacements = true, allowTitleUpdates = false, destructiveApproval = false } = {}) {
    const prepared = prepareImportedScheduleRows(rows);
    const { sourceRows, groupedRows, skippedRows, groups, diagnostics } = prepared;
    const safeAllowDuplicateMerges = Boolean(allowDuplicateMerges && destructiveApproval);

    let createdSchedules = 0;
    let updatedSchedules = 0;
    let createdPlacements = 0;
    let skippedPlacements = 0;
    let correctedDurations = 0;
    let restoredPlacements = 0;
    let reboundPlacements = 0;
    let unresolvedCollisions = 0;
    const scheduleConflicts = [];
    let mergedDuplicateSchedules = 0;
    let suspiciousSpanGroups = 0;
    let suspiciousSpanRows = 0;
    const removedScheduleIds = [];
    const removedScheduleReplacements = {};
    let firstScheduleId = '';

    groups.forEach((group) => {
      if (group?.spansCalendarYears || group?.suspiciousSpan) {
        suspiciousSpanGroups += 1;
        const groupRows = Array.isArray(group?.rows) ? group.rows.length : 0;
        suspiciousSpanRows += groupRows;
        skippedPlacements += groupRows;
        diagnostics.suspiciousSpanGroups = (diagnostics.suspiciousSpanGroups || 0) + 1;
        diagnostics.suspiciousSpanRows = (diagnostics.suspiciousSpanRows || 0) + groupRows;
        return;
      }
      const groupFileKeys = groupImportedFileKeys(group);
      let schedule = findExistingScheduleForImportedGroup(group, groupFileKeys);
      let createdThisSchedule = false;
      let scheduleWasAutoImported = schedule
        ? (scheduleLooksAutoImported(schedule) && !scheduleHasManualOrUserContent(schedule))
        : false;
      if (!schedule) {
        if (!allowCreateMissing) return;
        schedule = createScheduleRecord({ title: group.title, startDate: group.startDate, endDate: group.endDate, dayStartHour: constants.DEFAULT_DAY_START_HOUR, dayEndHour: constants.DEFAULT_DAY_END_HOUR, dayStartMinutes: constants.DEFAULT_DAY_START_MINUTES, dayEndMinutes: constants.DEFAULT_DAY_END_MINUTES });
        state.schedules.unshift(schedule);
        createdSchedules += 1;
        createdThisSchedule = true;
        scheduleWasAutoImported = true;
      }
      const duplicateSchedules = safeAllowDuplicateMerges ? findMergeableDuplicateSchedulesForImportedGroup(schedule, group, groupFileKeys) : [];
      duplicateSchedules.forEach((duplicate) => {
        mergeImportedSchedulePlacements(schedule, duplicate, group.key);
        removedScheduleIds.push(duplicate.id);
        removedScheduleReplacements[duplicate.id] = schedule.id;
      });
      if (duplicateSchedules.length) {
        // Stage duplicate schedule-row removal only. The duplicate remains in local state
        // until its backing record is actually deleted, so a Supabase failure cannot
        // make the browser pretend a still-existing remote fundraiser disappeared.
        mergedDuplicateSchedules += duplicateSchedules.length;
      }
      if (scheduleWasAutoImported) {
        if (createdThisSchedule || allowTitleUpdates) schedule.title = group.title || schedule.title;
        schedule.startDate = group.startDate || schedule.startDate;
        schedule.endDate = group.endDate || schedule.endDate;
      }
      const preservedLiveBreaks = collectLiveBreakPreserveMap(schedule, group.key);
      const shouldRefreshPlacements = Boolean(allowRefreshPlacements || createdThisSchedule || duplicateSchedules.length);
      if (!createdThisSchedule) updatedSchedules += 1;
      const scheduleableRows = group.rows.filter((entry) => !entry?.isNonSpecific && canBuildImportedPlacement(entry) && entry?.dateKey && Number.isFinite(importedRowStartMinutes(entry.row)));
      const totals = summarizeImportedRows(group.rows);
      schedule.meta = {
        ...(schedule.meta || {}),
        autoCreatedFromReports: Boolean(scheduleWasAutoImported || createdThisSchedule),
        importedFundraiserKey: group.key,
        importedFromReports: true,
        importedDriveStartDate: group.startDate,
        importedDriveEndDate: group.endDate,
        importedBroadcastTotalDollars: totals.importedBroadcastTotalDollars,
        importedProgramSpecificBroadcastTotalDollars: totals.importedProgramSpecificBroadcastTotalDollars,
        importedNonSpecificBroadcastTotalDollars: totals.importedNonSpecificBroadcastTotalDollars,
        importedPledgesTotal: totals.importedPledgesTotal,
        reportedBroadcastTotalDollars: totals.reportedBroadcastTotalDollars
      };
      if (!firstScheduleId) firstScheduleId = schedule.id;
      if (!dirtySchedules.includes(schedule)) dirtySchedules.push(schedule);
      const existingKeys = new Set((schedule.placements || []).map((placement) => placement.sourceAiringHash || `${placement.programId}|${placement.dateKey}|${placement.startMinutes}`));
      const existingSignatureMap = new Map((schedule.placements || []).filter((placement) => placement?.importedFromReport).map((placement, index) => [placementSignature(placement, group.key), index]));
      if (shouldRefreshPlacements) scheduleableRows.forEach((prepared) => {
        const placement = applyPreservedLiveBreakFlag(buildPlacementFromImportedAiring(prepared), preservedLiveBreaks, group.key);
        if (!placement) return;
        placement.importedFundraiserKey = group.key;
        const conflict = importedScheduleConflict(schedule, placement);
        if (conflict) {
          scheduleConflicts.push(conflict);
          skippedPlacements += 1;
          return;
        }
        const existingAtSlot = findPlacementForSlot(schedule, placement.startSlotKey);
        if (existingAtSlot && scheduledPlacementMatchesImported(existingAtSlot, placement)) {
          // A manually restored block that exactly matches an imported airing should keep
          // its calendar identity, but it can safely inherit the report evidence attached
          // to that exact slot. This never replaces a different scheduled program.
          existingAtSlot.importedFromReport = true;
          existingAtSlot.manualResultRecorded = false;
          existingAtSlot.manualBroadcastDollars = 0;
          existingAtSlot.manualPledgeCount = 0;
          existingAtSlot.manualResultUpdatedAt = '';
          existingAtSlot.importedBroadcastDollars = Number(placement.importedBroadcastDollars || 0) || 0;
          if (placement.sourceAiringHash) existingAtSlot.sourceAiringHash = placement.sourceAiringHash;
          if (placement.sourceImportBatchId) existingAtSlot.sourceImportBatchId = placement.sourceImportBatchId;
          if (placement.importedFundraiserKey) existingAtSlot.importedFundraiserKey = placement.importedFundraiserKey;
          if (placement.sourceName) existingAtSlot.sourceName = placement.sourceName;
          existingAtSlot.sourceLabel = placement.sourceLabel || existingAtSlot.sourceLabel || 'Imported report';
          existingAtSlot.nolaCode = placement.nolaCode || existingAtSlot.nolaCode || '';
          existingAtSlot.importMatchMethod = placement.importMatchMethod || existingAtSlot.importMatchMethod || '';
          existingAtSlot.importMatchReason = placement.importMatchReason || existingAtSlot.importMatchReason || '';
          skippedPlacements += 1;
          return;
        }
        const dedupeKey = placement.sourceAiringHash || `${placement.programId}|${placement.dateKey}|${placement.startMinutes}`;
        const signature = placementSignature(placement, group.key);
        if (existingKeys.has(dedupeKey)) { skippedPlacements += 1; return; }
        if (existingSignatureMap.has(signature)) {
          const existingIndex = existingSignatureMap.get(signature);
          const existingPlacement = schedule.placements[existingIndex];
          if (existingPlacement) {
            const mergedPlacement = {
              ...existingPlacement,
              ...placement,
              id: existingPlacement.id || placement.id,
              breakMode: canonicalScheduleBreakMode(existingPlacement) || canonicalScheduleBreakMode(placement),
              breakModeSource: breakModeSourceValue(existingPlacement) || breakModeSourceValue(placement),
              liveBreakFlag: hasLiveBreakFlag(existingPlacement) || hasLiveBreakFlag(placement),
              liveBreakNotes: hasLiveBreakFlag(existingPlacement)
                ? (existingPlacement.liveBreakNotes || '')
                : (hasLiveBreakFlag(placement) ? (placement.liveBreakNotes || '') : ''),
              isNonPledge: Boolean(existingPlacement.isNonPledge),
              breakInfoComplete: Boolean(existingPlacement.breakInfoComplete),
              transferredToStation: Boolean(existingPlacement.transferredToStation),
              importedBroadcastDollars: Number(placement.importedBroadcastDollars || 0) || 0,
              sourceAiringHash: placement.sourceAiringHash || existingPlacement.sourceAiringHash || ''
            };
            schedule.placements[existingIndex] = applyPreservedLiveBreakFlag(mergedPlacement, preservedLiveBreaks, group.key);
            if (placement.sourceAiringHash) existingKeys.add(placement.sourceAiringHash);
            skippedPlacements += 1;
            return;
          }
        }
        schedule.placements.push(placement);
        existingKeys.add(dedupeKey);
        existingSignatureMap.set(signature, schedule.placements.length - 1);
        createdPlacements += 1;
        if (placement.durationCorrectedFromLibrary) correctedDurations += 1;
      });
      // Existing calendar blocks are authoritative. Imported rows never replace them here.
    });

    if (activateFirst && firstScheduleId) {
      state.activeScheduleId = firstScheduleId;
      const active = getActiveSchedule();
      if (active) applyScheduleToView(active);
    }

    diagnostics.clusteredFundraisers = groups.length;
    return {
      schedulesCreated: createdSchedules,
      schedulesUpdated: updatedSchedules,
      placementsCreated: createdPlacements,
      placementsSkipped: skippedPlacements,
      skippedRows: skippedRows + suspiciousSpanRows,
      correctedDurations,
      restoredPlacements,
      reboundPlacements,
      unresolvedCollisions,
      scheduleConflicts: scheduleConflicts.length,
      scheduleConflictDetails: scheduleConflicts.slice(0, 25),
      mergedDuplicateSchedules,
      suspiciousSpanGroups,
      suspiciousSpanRows,
      removedScheduleIds: [...new Set(removedScheduleIds.filter(Boolean))],
      removedScheduleReplacements: { ...removedScheduleReplacements },
      fundraiserCount: Math.max(0, groups.length - suspiciousSpanGroups),
      diagnostics
    };
  }

  async function deleteMergedImportedScheduleRecords(scheduleIds = [], { explicitApproval = false, replacementScheduleIds = {} } = {}) {
    if (!explicitApproval) {
      console.warn('Blocked imported schedule deletion because explicit manual approval was not supplied.');
      return 0;
    }
    const wanted = [...new Set((Array.isArray(scheduleIds) ? scheduleIds : []).map((id) => utils.normalizeText(id)).filter(Boolean))];
    if (!wanted.length) return 0;

    const removedIds = [];
    const remoteDelete = state.scheduleStoreMode === 'remote' && state.client;
    if (remoteDelete) {
      for (const scheduleId of wanted) {
        try {
          await App.data.deleteScheduleRemote(scheduleId);
          removedIds.push(scheduleId);
        } catch (error) {
          console.warn('Remote duplicate imported fundraiser delete failed.', scheduleId, error);
          state.scheduleStoreMode = 'local';
          state.scheduleSyncMessage = `Remote duplicate cleanup failed. The failed duplicate remains visible in this browser. ${error.message || ''}`.trim();
          break;
        }
      }
    } else {
      removedIds.push(...wanted);
    }

    if (removedIds.length) {
      const removedSet = new Set(removedIds);
      const activeId = utils.normalizeText(state.activeScheduleId || '');
      const replacementId = removedSet.has(activeId)
        ? utils.normalizeText(replacementScheduleIds?.[activeId] || '')
        : '';
      state.schedules = (state.schedules || []).filter((item) => !removedSet.has(utils.normalizeText(item?.id || '')));
      if (removedSet.has(activeId)) {
        const replacement = (state.schedules || []).find((item) => utils.normalizeText(item?.id || '') === replacementId);
        state.activeScheduleId = replacement?.id || state.schedules?.[0]?.id || '';
      }
    }
    utils.storageSet(constants.SCHEDULE_STORAGE_KEY, state.schedules);
    return removedIds.length;
  }


  function closeScheduleRepairOptionsPanel() {
    document.getElementById('schedule-repair-options-panel')?.remove();
  }

  function repairOptionRow({ key, label, detail, checked = false, disabled = false, danger = false }) {
    return `
      <label style="display:block;margin:.65rem 0;padding:.65rem .75rem;border:1px solid #d8e0eb;border-radius:10px;background:${danger ? '#fff8f2' : '#fff'};">
        <span style="display:flex;gap:.55rem;align-items:flex-start;">
          <input type="checkbox" data-repair-option="${utils.escapeHtml(key)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''} style="margin-top:.2rem;">
          <span><strong>${utils.escapeHtml(label)}</strong><br><span class="muted">${utils.escapeHtml(detail)}</span></span>
        </span>
      </label>`;
  }

  function repairGroupPreviewRows(analysis = {}) {
    const rows = (analysis.groupSummaries || []).filter((group) => group.duplicateIds?.length || !group.scheduleId).slice(0, 8);
    if (!rows.length) return '<div class="muted">No duplicate or missing imported fundraiser schedule records were found.</div>';
    return `<div style="max-height:180px;overflow:auto;border:1px solid #e1e7ef;border-radius:10px;background:#fbfdff;">
      ${rows.map((group) => `<div style="padding:.55rem .7rem;border-bottom:1px solid #edf1f6;">
        <strong>${utils.escapeHtml(group.title || `${group.startDate} – ${group.endDate}`)}</strong><br>
        <span class="muted">${utils.escapeHtml(group.startDate || '')}${group.endDate && group.endDate !== group.startDate ? ` – ${utils.escapeHtml(group.endDate)}` : ''} · ${utils.formatCount(group.rowCount || 0)} imported row${group.rowCount === 1 ? '' : 's'}${group.duplicateIds?.length ? ` · would merge ${utils.formatCount(group.duplicateIds.length)} duplicate schedule${group.duplicateIds.length === 1 ? '' : 's'}` : ''}${!group.scheduleId ? ' · would create schedule' : ''}</span>
      </div>`).join('')}
    </div>`;
  }

  function confirmImportedScheduleDestructiveRepair(analysis = {}, options = {}) {
    if (!options.merge) return true;
    const duplicateGroups = (analysis.groupSummaries || []).filter((group) => group.duplicateIds?.length);
    const preview = duplicateGroups.slice(0, 6).map((group) => {
      const range = group.startDate && group.endDate && group.startDate !== group.endDate
        ? `${group.startDate} through ${group.endDate}`
        : (group.startDate || group.endDate || 'date range unavailable');
      return `${group.title || group.scheduleTitle || 'Fundraiser'} (${range}): ${utils.formatCount(group.duplicateIds.length)} duplicate schedule row${group.duplicateIds.length === 1 ? '' : 's'} could be removed after its imported placements are merged.`;
    });
    const more = duplicateGroups.length > preview.length
      ? `And ${utils.formatCount(duplicateGroups.length - preview.length)} more duplicate fundraiser group${duplicateGroups.length - preview.length === 1 ? '' : 's'}.`
      : '';
    const lines = [
      'MANUAL SCHEDULE CHECK REQUIRED',
      '',
      'Imported fundraiser reports are the factual record of what actually aired, but they do not get permission to erase saved Scheduling work automatically.',
      '',
      `Merge is selected. ${utils.formatCount(analysis.mergeableSchedules || 0)} duplicate imported-only schedule row${Number(analysis.mergeableSchedules || 0) === 1 ? '' : 's'} may be removed only after its imported placements are copied into the retained schedule.`,
      ...preview,
      more,
      '',
      'Schedules containing manual/user-created blocks are not eligible for this automatic duplicate cleanup.',
      'Review the Scheduling calendar before authorizing this repair.',
      'Type APPLY SCHEDULE CHANGES to continue. Cancel or any other text makes no destructive schedule change.'
    ].filter(Boolean);
    const typed = window.prompt(lines.join('\n'));
    return String(typed || '').trim().toUpperCase() === 'APPLY SCHEDULE CHANGES';
  }

  async function openScheduleRepairOptions(defaultOptions = {}) {
    if (!canScheduleEdit()) { setNotice('Sign in as admin to review imported schedule repairs.', 'warn'); return; }
    setNotice('Scanning imported airings for schedule repair options…');
    let rows = [];
    try {
      rows = Array.isArray(defaultOptions.rows) ? defaultOptions.rows : await App.data.fetchImportedAirings();
    } catch (error) {
      console.error(error);
      setNotice(error.message || 'Could not read imported airings for schedule repair options.', 'warn');
      return;
    }
    const analysis = analyzeImportedScheduleRepairs(rows);
    closeScheduleRepairOptionsPanel();
    const panel = document.createElement('div');
    panel.id = 'schedule-repair-options-panel';
    panel.innerHTML = `
      <div style="position:fixed;inset:0;background:rgba(15,25,39,.46);z-index:2500;display:flex;align-items:flex-start;justify-content:center;padding:5vh 1rem;overflow:auto;">
        <section role="dialog" aria-modal="true" aria-label="Schedule Repair Options" style="width:min(760px,96vw);background:#fff;border-radius:16px;box-shadow:0 20px 70px rgba(0,0,0,.35);padding:1.1rem 1.2rem;">
          <div style="display:flex;justify-content:space-between;gap:1rem;align-items:flex-start;">
            <div>
              <h3 style="margin:.1rem 0 .25rem;">Schedule Repair Options</h3>
              <p class="muted" style="margin:.2rem 0 .7rem;">Preview only. Nothing changes until you choose repairs and click Apply Selected Repairs.</p>
            </div>
            <button type="button" class="ghost" data-repair-close>Close</button>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:.5rem;margin:.75rem 0;">
            <div class="stat-card"><strong>${utils.formatCount(analysis.groups.length)}</strong><br><span class="muted">fundraiser clusters</span></div>
            <div class="stat-card"><strong>${utils.formatCount(analysis.mergeableSchedules)}</strong><br><span class="muted">duplicates to merge</span></div>
            <div class="stat-card"><strong>${utils.formatCount(analysis.missingSchedules)}</strong><br><span class="muted">missing schedules</span></div>
            <div class="stat-card"><strong>${utils.formatCount(analysis.renameCandidates)}</strong><br><span class="muted">possible title changes</span></div>
          </div>
          ${repairGroupPreviewRows(analysis)}
          <h4 style="margin:1rem 0 .35rem;">Recommended Repairs</h4>
          ${repairOptionRow({ key: 'merge', label: 'Merge overlapping imported fundraiser schedules', detail: `${utils.formatCount(analysis.mergeableSchedules)} duplicate imported-only schedule${analysis.mergeableSchedules === 1 ? '' : 's'} found. This is the narrow repair for duplicate June-style entries.`, checked: false, disabled: analysis.mergeableSchedules <= 0 })}
          ${repairOptionRow({ key: 'create', label: 'Create missing schedules from imported rows', detail: `${utils.formatCount(analysis.missingSchedules)} fundraiser cluster${analysis.missingSchedules === 1 ? '' : 's'} have imported rows but no schedule/dropdown record.`, checked: analysis.missingSchedules > 0, disabled: analysis.missingSchedules <= 0 })}
          ${repairOptionRow({ key: 'refresh', label: 'Refresh imported report evidence', detail: `Adds missing imported placements and refreshes matching report evidence/totals. It never deletes existing schedule blocks or replaces a conflicting scheduled title.`, checked: false })}
          <h4 style="margin:1rem 0 .35rem;">Optional Cleanup</h4>
          ${repairOptionRow({ key: 'titles', label: 'Rename imported schedules', detail: `Optional only. ${utils.formatCount(analysis.renameCandidates)} existing imported schedule title${analysis.renameCandidates === 1 ? '' : 's'} differ from the generated Imported pledge date-range title. Leave this unchecked to preserve your fundraiser names.`, checked: false, disabled: analysis.renameCandidates <= 0 })}
          <div style="display:flex;gap:.5rem;justify-content:flex-end;margin-top:1rem;flex-wrap:wrap;">
            <button type="button" class="ghost" data-repair-close>Cancel</button>
            <button type="button" class="primary" data-repair-apply>Apply Selected Repairs</button>
          </div>
        </section>
      </div>`;
    document.body.appendChild(panel);
    panel.querySelectorAll('[data-repair-close]').forEach((button) => button.addEventListener('click', closeScheduleRepairOptionsPanel));
    panel.querySelector('[data-repair-apply]')?.addEventListener('click', async () => {
      const selected = new Set([...panel.querySelectorAll('[data-repair-option]:checked')].map((input) => input.getAttribute('data-repair-option')));
      if (!selected.size) {
        setNotice('No schedule repairs selected. Nothing was changed.', 'warn');
        return;
      }
      closeScheduleRepairOptionsPanel();
      const summary = await buildSchedulesFromImportedReports({
        rows,
        activateFirst: true,
        allowDuplicateMerges: selected.has('merge'),
        allowCreateMissing: selected.has('create'),
        allowRefreshPlacements: selected.has('refresh'),
        allowTitleUpdates: selected.has('titles')
      });
      if (summary) {
        const selectedLabels = [...selected].join(', ');
        const removalNote = summary.failedScheduleRecordDeletes
          ? `${utils.formatCount(summary.removedScheduleRecords || 0)} duplicate rows removed; ${utils.formatCount(summary.failedScheduleRecordDeletes)} remain because deletion failed.`
          : `${utils.formatCount(summary.removedScheduleRecords || 0)} duplicate rows removed.`;
        setNotice(`Applied selected schedule repairs (${selectedLabels}). ${removalNote} ${utils.formatCount(summary.schedulesCreated || 0)} schedules created, ${utils.formatCount(summary.placementsCreated || 0)} placements added. Existing titles were ${selected.has('titles') ? 'allowed to update' : 'preserved'}.`);
      }
    });
    setNotice(`Schedule Repair Options found ${utils.formatCount(analysis.mergeableSchedules)} duplicate schedule${analysis.mergeableSchedules === 1 ? '' : 's'} and ${utils.formatCount(analysis.missingSchedules)} missing schedule${analysis.missingSchedules === 1 ? '' : 's'}.`);
  }

  async function buildSchedulesFromImportedReports(options = {}) {
    if (!canScheduleEdit()) { setNotice('Sign in as admin to build fundraiser calendars from imported reports.', 'warn'); return null; }
    const rows = Array.isArray(options.rows) ? options.rows : await App.data.fetchImportedAirings();
    const destructiveRequested = Boolean(options.allowDuplicateMerges);
    if (destructiveRequested) {
      const repairAnalysis = analyzeImportedScheduleRepairs(rows);
      const approved = confirmImportedScheduleDestructiveRepair(repairAnalysis, {
        merge: Boolean(options.allowDuplicateMerges)
      });
      if (!approved) {
        setNotice('Imported schedule repair cancelled. No schedule rows or placements were removed.', 'warn');
        return null;
      }
    }
    const preflightConflicts = analyzeImportedScheduleConflicts(rows);
    if (preflightConflicts.length && options.promptOnConflicts !== false) {
      const proceedSafely = window.confirm(importedScheduleConflictPrompt(preflightConflicts));
      if (!proceedSafely) {
        setNotice(`Imported report results were kept, but no calendar changes were made because ${utils.formatCount(preflightConflicts.length)} schedule conflict${preflightConflicts.length === 1 ? '' : 's'} need review.`, 'warn');
        return {
          schedulesCreated: 0,
          schedulesUpdated: 0,
          placementsCreated: 0,
          placementsSkipped: 0,
          skippedRows: 0,
          correctedDurations: 0,
          restoredPlacements: 0,
          reboundPlacements: 0,
          unresolvedCollisions: preflightConflicts.length,
          scheduleConflicts: preflightConflicts.length,
          scheduleConflictDetails: preflightConflicts.slice(0, 25),
          scheduleChangesSkipped: true,
          mergedDuplicateSchedules: 0,
          suspiciousSpanGroups: 0,
          suspiciousSpanRows: 0,
          removedScheduleIds: [],
          fundraiserCount: 0,
          diagnostics: { inputRows: rows.length, droppedRows: [] }
        };
      }
    }
    const dirtySchedules = [];
    const summary = mergeImportedRowsIntoSchedules(rows, {
      activateFirst: options.activateFirst !== false,
      dirtySchedules,
      allowDuplicateMerges: Boolean(options.allowDuplicateMerges),
      allowCreateMissing: options.allowCreateMissing !== false,
      allowRefreshPlacements: options.allowRefreshPlacements !== false,
      allowTitleUpdates: Boolean(options.allowTitleUpdates),
      destructiveApproval: destructiveRequested
    });
    summary.scheduleConflicts = Math.max(Number(summary.scheduleConflicts || 0) || 0, preflightConflicts.length);
    if (preflightConflicts.length) summary.scheduleConflictDetails = preflightConflicts.slice(0, 25);
    for (const schedule of dirtySchedules) {
      await persistSchedules(schedule);
    }
    if (summary.removedScheduleIds?.length) {
      summary.removedScheduleRecords = await deleteMergedImportedScheduleRecords(summary.removedScheduleIds, {
        explicitApproval: destructiveRequested,
        replacementScheduleIds: summary.removedScheduleReplacements || {}
      });
      summary.failedScheduleRecordDeletes = Math.max(0, summary.removedScheduleIds.length - summary.removedScheduleRecords);
    } else {
      summary.removedScheduleRecords = 0;
      summary.failedScheduleRecordDeletes = 0;
    }
    renderAll();
    const noteBits = [
      `Imported reports built ${utils.formatCount(summary.placementsCreated)} scheduler entries across ${utils.formatCount(summary.fundraiserCount)} fundraisers.`,
      `${utils.formatCount(summary.placementsSkipped)} duplicates were skipped.`
    ];
    const diag = summary.diagnostics || {};
    if (summary.skippedRows) {
      noteBits.push(`${utils.formatCount(summary.skippedRows)} airings could not be placed automatically.`);
      const reasonBits = [];
      if (diag.noLibraryMatch) reasonBits.push(`${utils.formatCount(diag.noLibraryMatch)} without a library match`);
      if (diag.badDate) reasonBits.push(`${utils.formatCount(diag.badDate)} with a bad or missing air date`);
      if (diag.badTime) reasonBits.push(`${utils.formatCount(diag.badTime)} with a bad or missing air time`);
      if (reasonBits.length) noteBits.push(`Breakdown: ${reasonBits.join(', ')}.`);
    }
    if (diag.clusteredFundraisers) noteBits.push(`${utils.formatCount(diag.clusteredFundraisers)} fundraiser clusters were identified from actual airing dates.`);
    if (summary.removedScheduleRecords) noteBits.push(`${utils.formatCount(summary.removedScheduleRecords)} duplicate imported fundraiser calendar row${summary.removedScheduleRecords === 1 ? '' : 's'} were merged and removed.`);
    if (summary.failedScheduleRecordDeletes) noteBits.push(`${utils.formatCount(summary.failedScheduleRecordDeletes)} duplicate calendar row${summary.failedScheduleRecordDeletes === 1 ? '' : 's'} could not be removed and remain visible for review.`);
    if (diag.collapsedDuplicateImports) noteBits.push(`${utils.formatCount(diag.collapsedDuplicateImports)} older imported duplicate row${diag.collapsedDuplicateImports === 1 ? '' : 's'} were collapsed before schedule build.`);
    if (summary.correctedDurations) noteBits.push(`${utils.formatCount(summary.correctedDurations)} durations were corrected from library runtimes.`);
    noteBits.push(state.scheduleSyncMessage);
    setNotice(noteBits.join(' '));
    if (summary.skippedRows && diag.droppedRows?.length) {
      const preview = diag.droppedRows.map((item) => ({
        title: item.title,
        air_date: item.airDate,
        air_time: item.airTime,
        reasons: item.reasons.join(', '),
        source_file: item.sourceFile
      }));
      console.table(preview);
      console.info('Build-from-import diagnostics', {
        inputRows: diag.inputRows,
        eligibleRows: diag.eligibleRows,
        noLibraryMatch: diag.noLibraryMatch,
        badDate: diag.badDate,
        badTime: diag.badTime,
        sampleDroppedRows: preview
      });
    }
    return summary;
  }

  function preferredVisibleEndMinutes(startMinutes, endMinutes) {
    return Math.min(1560,Math.max(Number(startMinutes)+60,Number(endMinutes)));
  }

  function applyScheduleToView(schedule) {
    if (!schedule) return;
    state.activeScheduleId = schedule.id;
    const windowConfig = getScheduleWindow(schedule);
    const visibleEndMinutes = preferredVisibleEndMinutes(windowConfig.startMinutes, windowConfig.endMinutes);
    state.scheduleView.dayStartMinutes = windowConfig.startMinutes;
    state.scheduleView.dayEndMinutes = visibleEndMinutes;
    state.scheduleView.dayStartHour = Math.floor(windowConfig.startMinutes / 60);
    state.scheduleView.dayEndHour = Math.floor(visibleEndMinutes / 60);
    state.scheduleDraft.title = schedule.title || '';
    state.scheduleDraft.startDate = schedule.startDate || '';
    state.scheduleDraft.endDate = schedule.endDate || '';
    state.scheduleDraft.dayStartMinutes = windowConfig.startMinutes;
    state.scheduleDraft.dayEndMinutes = windowConfig.endMinutes;
    state.scheduleDraft.onlineDollars = Number(schedule.onlineDollars || 0) || 0;
    state.scheduleDraft.mailDollars = Number(schedule.mailDollars || 0) || 0;
    state.scheduleDraft.goalDollars = Number(schedule.goalDollars || 0) || 0;
    void ensureScheduleBroadcastTotal(schedule);
  }

  function visibleDateKeys(schedule) {
    let last=schedule.endDate;
    for (const p of schedule.placements||[]) {
      if (!p?.dateKey || p.dateKey<schedule.startDate || p.dateKey>schedule.endDate) continue;
      const offset=Math.max(0,Math.ceil((Number(p.startMinutes||0)+placementCalendarDuration(p)-120)/1440)-1);
      const date=utils.plusDays(p.dateKey,offset);
      if (date>last) last=date;
    }
    return utils.datesBetween(schedule.startDate,last);
  }

  function allOccurrences(schedule) {
    return (schedule?.placements || []).slice().sort((a, b) => {
      if (a.dateKey !== b.dateKey) return a.dateKey.localeCompare(b.dateKey);
      return Number(a.startMinutes || 0) - Number(b.startMinutes || 0);
    });
  }

  function annotatePlacements(schedule) {
    const counts = new Map();
    return allOccurrences(schedule).map((placement) => {
      const key = String(placement.programId || placement.programTitle || '');
      const prior = counts.get(key) || 0;
      counts.set(key, prior + 1);
      return { ...placement, isFirstRun: prior === 0, repeatIndex: prior + 1, __sourcePlacement: placement };
    });
  }

  function scheduleRelativeMinute(dateKey, anchorDateKey, minutes) {
    return (Date.parse(String(dateKey)+'T00:00:00Z')-Date.parse(String(anchorDateKey)+'T00:00:00Z'))/60000+Number(minutes);
  }

  function findPlacementOverlap(schedule,dateKey,startMinutes,endMinutes,ignoreId='') {
    return (schedule?.placements||[]).find(p=>{
      if (!p?.dateKey || (ignoreId && p.id===ignoreId)) return false;
      const start=scheduleRelativeMinute(p.dateKey,dateKey,p.startMinutes);
      return start<Number(endMinutes) && start+placementCalendarDuration(p)>Number(startMinutes);
    })||null;
  }

  function findPlacementForSlot(schedule,slotKey) {
    const [dateKey,minutesRaw]=String(slotKey).split('|');
    const minutes=Number(minutesRaw||0);
    const exact=(schedule?.placements||[]).find(p=>p?.dateKey===dateKey && Number(p.startMinutes)===minutes);
    return exact || findPlacementOverlap(schedule,dateKey,minutes,minutes+1);
  }

  function findPlacementById(schedule, placementId) {
    return (schedule?.placements || []).find((placement) => placement.id === placementId) || null;
  }

  function slotLabel(dateKey, minutes) {
    return `${formatScheduleDay(dateKey)} · ${utils.minutesToLabel(minutes)}`;
  }

  function scheduleRowLookupId(row = {}) {
    const direct = String(derive.programId(row) || '').trim();
    if (direct) return direct;
    const titleKey = utils.normalizeLookupKey(derive.title(row));
    const nolaKey = utils.normalizeLookupKey(derive.nola(row));
    if (!(titleKey || nolaKey)) return '';
    return `lookup:${titleKey}|${nolaKey}`;
  }

  function getProgramRowById(programId) {
    const key = String(programId || '').trim();
    if (!key) return null;
    const lookup = getProgramLookupCache();
    return lookup.byProgramId.get(key) || lookup.byLookupId.get(key) || null;
  }

  function isWeekendDateKey(dateKey) {
    const date = new Date(`${dateKey}T00:00:00`);
    if (Number.isNaN(date.getTime())) return false;
    const day = date.getDay();
    return day === 0 || day === 6;
  }

  function hasLiveBreakFlag(placement = {}) {
    return canonicalScheduleBreakMode(placement) === BREAK_MODES.LIVE || canonicalScheduleLiveBreakFlag(placement);
  }

  function liveBreakFlagLabel(placement = {}) {
    return hasLiveBreakFlag(placement) ? 'Live break flagged' : 'No live-break flag';
  }

  function timingLocalCutinSummary(timings = []) {
    if (!Array.isArray(timings) || !timings.length) return 'Local cut-ins: no break timings yet';
    const cutins = timings
      .map((row) => timingValue(row, ['local_cutin_seconds', 'local_cutin', 'local_cutin_length_seconds']))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (!cutins.length) return 'Local cut-ins: none';
    return `Local cut-ins: ${cutins.length} total · ${cutins.map((value) => utils.formatSeconds(value)).join(', ')}`;
  }

  function timingExportSummary(timings = []) {
    const rows = normalizeScheduledTimingRows(timings);
    if (!rows.length) return 'Break timings: TBD';
    const summaries = rows
      .map((entry) => [
        entry.label,
        `Program ${Number.isFinite(entry.programSeconds) ? utils.formatSeconds(entry.programSeconds) : '—'}`,
        `Break ${Number.isFinite(entry.breakSeconds) ? utils.formatSeconds(entry.breakSeconds) : 'TBD'}`,
        `Local Cut In ${Number.isFinite(entry.localCutInSeconds) ? utils.formatSeconds(entry.localCutInSeconds) : 'TBD'}`,
        entry.note || ''
      ].filter(Boolean).join(' | '))
      .map((value) => utils.normalizeText(value))
      .filter(Boolean);
    if (summaries.length) {
      const preview = summaries.slice(0, 4).join(' | ');
      const suffix = summaries.length > 4 ? ` | +${summaries.length - 4} more` : '';
      return `Break timings: ${preview}${suffix}`;
    }
    return timingLocalCutinSummary(timings);
  }

  function timingExportLines(timings = []) {
    const rows = normalizeScheduledTimingRows(timings);
    if (!rows.length) return ['Break timings: TBD'];
    const actLabelWidth = Math.max(5, ...rows.map((entry) => String(entry.label || '').length));
    return ['Break timings:'].concat(rows.map((entry) => {
      const label = String(entry.label || 'Act').padEnd(actLabelWidth, ' ');
      const program = Number.isFinite(entry.programSeconds) ? utils.formatSeconds(entry.programSeconds) : '—';
      const breakValue = Number.isFinite(entry.breakSeconds) ? utils.formatSeconds(entry.breakSeconds) : 'TBD';
      const localValue = Number.isFinite(entry.localCutInSeconds) ? utils.formatSeconds(entry.localCutInSeconds) : 'TBD';
      const note = entry.note ? ` | ${entry.note}` : '';
      return `  ${label} | Program ${program} | Break ${breakValue} | Local Cut In ${localValue}${note}`;
    }));
  }

  function historyGroupKey(row = {}) {
    return utils.normalizeLookupKey([
      row?.fundraiser_label || row?.drive_label || row?.drive_column || '',
      row?.drive_start_date || row?.drive_date || row?.air_date || utils.dateKeyFromDate(row?.aired_at) || '',
      row?.drive_end_date || ''
    ].join('|'));
  }

  function historicalFundraiserCount(row = {}, detail = null) {
    const direct = Number(utils.firstNonEmpty(
      row?.fundraiser_count,
      row?.drive_count,
      row?.fundraiser_total,
      row?.historical_fundraiser_count
    ) || 0) || 0;
    if (direct > 0) return direct;
    const groups = new Set();
    const driveResults = Array.isArray(detail?.driveResults) ? detail.driveResults : [];
    const airings = Array.isArray(detail?.airings) ? detail.airings : [];
    driveResults.forEach((entry) => {
      const key = historyGroupKey(entry);
      if (key) groups.add(key);
    });
    airings.forEach((entry) => {
      const key = historyGroupKey(entry);
      if (key) groups.add(key);
    });
    return groups.size;
  }

  function historicalAiringHistoryLines(detail = null) {
    const airings = Array.isArray(detail?.airings) ? detail.airings : [];
    const driveResults = Array.isArray(detail?.driveResults) ? detail.driveResults : [];
    const rows = airings.length ? airings : driveResults;
    const seen = new Set();
    const values = [];
    rows.forEach((row) => {
      const when = utils.rowLocalDateTime(row, { preferDriveFallback: !airings.length });
      const label = utils.rowDisplayDateTime(row, '', { preferDriveFallback: !airings.length });
      const normalized = utils.normalizeText(label);
      if (!normalized || seen.has(normalized)) return;
      seen.add(normalized);
      values.push({ label: normalized, sortTs: when instanceof Date && !Number.isNaN(when.getTime()) ? when.getTime() : Number.MAX_SAFE_INTEGER });
    });
    return values.sort((a, b) => a.sortTs - b.sortTs || a.label.localeCompare(b.label)).map((entry) => entry.label);
  }

  async function ensureScheduleExportDetails(rows = []) {
    const programIds = [...new Set((Array.isArray(rows) ? rows : [])
      .filter((item) => !item?.isNonPledge && item?.programId)
      .map((item) => String(item.programId || '').trim())
      .filter(Boolean))];
    if (!state.client || !programIds.length) return;
    await ensureScheduledDetailsBatch(programIds);
  }

  function lengthMetaLabel(row = {}) {
    const runtimeMinutes = derive.runtimeMinutes(row);
    const runtimeClock = derive.actualRuntimeLabel(row);
    if (runtimeMinutes && runtimeClock !== '—') return `${runtimeMinutes} min · ${runtimeClock}`;
    if (runtimeMinutes) return `${runtimeMinutes} min`;
    if (runtimeClock !== '—') return runtimeClock;
    return 'Length unknown';
  }

  function ensureNonPledgeRowsLoaded() {
    if (!state.scheduleNonPledgeMode) return;
    if (state.nonPledgeLoadState === 'ready' || state.nonPledgeLoadState === 'loading') return;
    App.data.refreshNonPledgeRows().then(() => {
      if (!els.scheduleProgramModal?.classList.contains('hidden')) renderProgramPicker();
    }).catch((error) => {
      console.warn('Non-pledge library load failed.', error);
      if (!els.scheduleProgramModal?.classList.contains('hidden')) {
        showScheduleModalWarning(`Program Library read warning: ${error.message || error}`, 'warn');
        renderProgramPicker();
      }
    });
  }

  function canScheduleEdit() {
    return Boolean(App.auth?.canEdit?.());
  }

  function isPlaceholderPlacement(placement = {}) {
    return Boolean(placement?.isPlaceholder || placement?.placementType === 'placeholder');
  }

  function isRegularSchedulePlacement(placement = {}) {
    return Boolean(placement?.placementType === 'regular');
  }

  function placementScheduleNote(placement = {}) {
    return utils.normalizeText(placement?.scheduleNote || placement?.schedule_note || placement?.planningNote || placement?.planning_note || '');
  }

  function placeholderTitle(placement = {}) {
    return utils.normalizeText(placement?.placeholderTitle || placement?.programTitle || placement?.title || 'Placeholder');
  }

  function placeholderLengthMinutes(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 60;
    return Math.max(15, Math.min(480, Math.round(numeric / 15) * 15));
  }

  const FUNDRAISING_WINDOW_PRIORITIES = new Set(['open', 'prefer', 'commit']);

  function normalizeFundraisingWindowPriority(value = '') {
    const raw = utils.normalizeText(value).toLowerCase();
    return FUNDRAISING_WINDOW_PRIORITIES.has(raw) ? raw : 'open';
  }

  function fundraisingWindowPriorityLabel(value = '') {
    const priority = normalizeFundraisingWindowPriority(value);
    if (priority === 'commit') return 'Commit to pledge';
    if (priority === 'prefer') return 'Prefer pledge';
    return 'Open to pledge';
  }

  function fundraisingWindowLengthMinutes(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 120;
    return Math.max(constants.DEFAULT_SLOT_MINUTES, Math.min(720, Math.round(numeric / constants.DEFAULT_SLOT_MINUTES) * constants.DEFAULT_SLOT_MINUTES));
  }

  function normalizedFundraisingWindows(schedule = {}) {
    const source = Array.isArray(schedule?.fundraisingWindows)
      ? schedule.fundraisingWindows
      : (Array.isArray(schedule?.fundraising_windows) ? schedule.fundraising_windows : []);
    return source.map((window) => {
      const dateKey = utils.normalizeText(window?.dateKey || window?.date_key || '');
      const startMinutes = Number(window?.startMinutes ?? window?.start_minutes);
      const rawEnd = Number(window?.endMinutes ?? window?.end_minutes);
      const rawLength = Number(window?.lengthMinutes ?? window?.length_minutes);
      const endMinutes = Number.isFinite(rawEnd) && rawEnd > startMinutes
        ? rawEnd
        : startMinutes + fundraisingWindowLengthMinutes(rawLength);
      return {
        id: utils.normalizeText(window?.id || '') || utils.makeId('pledge-window'),
        dateKey,
        startMinutes,
        endMinutes,
        priority: normalizeFundraisingWindowPriority(window?.priority || window?.intent || ''),
        note: utils.normalizeText(window?.note || window?.notes || '')
      };
    }).filter((window) =>
      window.dateKey
      && Number.isFinite(window.startMinutes)
      && Number.isFinite(window.endMinutes)
      && window.endMinutes > window.startMinutes
    ).sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.startMinutes - b.startMinutes);
  }

  function fundraisingWindowForSlot(schedule = {}, slotKey = '') {
    const [dateKey, minutesRaw] = String(slotKey || '').split('|');
    const minutes = Number(minutesRaw);
    if (!dateKey || !Number.isFinite(minutes)) return null;
    return normalizedFundraisingWindows(schedule).find((window) =>
      window.dateKey === dateKey
      && minutes >= Number(window.startMinutes)
      && minutes < Number(window.endMinutes)
    ) || null;
  }

  function fundraisingWindowOverlaps(schedule = {}, candidate = {}, ignoreId = '') {
    return normalizedFundraisingWindows(schedule).some((window) =>
      window.id !== ignoreId
      && window.dateKey === candidate.dateKey
      && Math.max(Number(window.startMinutes), Number(candidate.startMinutes)) < Math.min(Number(window.endMinutes), Number(candidate.endMinutes))
    );
  }

  function toDisplayFundraisingWindow(window = {},windowStartMinutes=-60,windowEndMinutes=1560) {
    const duration=Math.max(constants.DEFAULT_SLOT_MINUTES,Number(window.endMinutes||0)-Number(window.startMinutes||0));
    return calendarDisplaySegments(window,duration,windowStartMinutes,windowEndMinutes);
  }

  function hasScheduleClipboard() {
    return Boolean(state.scheduleClipboard?.programId || state.scheduleClipboard?.isPlaceholder || state.scheduleClipboard?.isRegular);
  }

  function copyPlacementToClipboard(placement) {
    if (!placement) return false;
    const placeholder = isPlaceholderPlacement(placement);
    const regular = isRegularSchedulePlacement(placement);
    state.scheduleClipboard = {
      programId: (placeholder || regular) ? '' : placement.programId,
      programTitle: placeholder ? placeholderTitle(placement) : placement.programTitle,
      placeholderTitle: placeholder ? placeholderTitle(placement) : '',
      scheduleNote: placementScheduleNote(placement),
      lengthMinutes: placeholderLengthMinutes(placement.lengthMinutes),
      breakMode: (placeholder || regular) ? '' : canonicalScheduleBreakMode(placement),
      breakModeSource: (placeholder || regular) ? '' : breakModeSourceValue(placement),
      liveBreakFlag: (placeholder || regular) ? false : hasLiveBreakFlag(placement),
      isNonPledge: Boolean(regular || (!placeholder && placement.isNonPledge)),
      isPlaceholder: placeholder,
      isRegular: regular,
      placementType: placeholder ? 'placeholder' : (regular ? 'regular' : ''),
      sourceName: (placeholder || regular) ? '' : (placement.sourceName || ''),
      sourceLabel: regular ? 'Regular schedule' : (placeholder ? '' : (placement.sourceLabel || '')),
      liveBreakNotes: (placeholder || regular) ? '' : (placement.liveBreakNotes || '')
    };
    return true;
  }

  function showScheduleModalWarning(text = '', type = 'warn') {
    state.scheduleModalWarning = { text, type };
    if (!els.scheduleModalWarning) return;
    if (!text) {
      els.scheduleModalWarning.className = 'notice-strip hidden';
      els.scheduleModalWarning.textContent = '';
      return;
    }
    els.scheduleModalWarning.textContent = text;
    els.scheduleModalWarning.className = 'notice-strip schedule-modal-warning';
    if (type) els.scheduleModalWarning.classList.add(type);
  }

  function scheduleSearchMinChars() {
    return 1;
  }

  function scheduleSlotYear(dateKey = '') {
    const raw = utils.normalizeText(dateKey);
    const match = raw.match(/^(\d{4})-/);
    return match ? Number(match[1]) : null;
  }

  function addAiringHistoryKey(map, key, dateValue) {
    const normalizedKey = utils.normalizeLookupKey(key);
    const normalizedDate = utils.normalizeText(dateValue);
    if (!normalizedKey || !normalizedDate) return;
    if (!map[normalizedKey]) map[normalizedKey] = new Set();
    map[normalizedKey].add(normalizedDate);
  }

  function buildScheduleAiringHistoryMap(rows = []) {
    const map = {};
    (rows || []).forEach((row) => {
      const dateValue = utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '';
      const id = row.manual_match_program_id || row.program_id || row.pledge_program_id;
      if (id) addAiringHistoryKey(map, 'id:'+id, dateValue);
      else {
        const title = row.matched_library_title || row.program_title || row.title || row.imported_program_title;
        if (title && row.nola_code) addAiringHistoryKey(map, 'identity:'+utils.nolaIdentityKey(row.nola_code,title), dateValue);
      }
    });
    return Object.fromEntries(Object.entries(map).map(([key, value]) => [key, [...value].sort().reverse()]));
  }


  function importedSlotMinute(row = {}) {
    const direct = utils.normalizeText(row.air_time);
    if (direct) {
      const match = direct.match(/^(\d{1,2})(?::?(\d{2}))?/);
      if (match) return (Number(match[1]) * 60) + Number(match[2] || 0);
    }
    const stamp = row.aired_at ? new Date(row.aired_at) : null;
    if (stamp && !Number.isNaN(stamp.getTime())) return (stamp.getHours() * 60) + stamp.getMinutes();
    return null;
  }

  function addImportedSlotKey(map, dateKey, startMinutes, kind, value) {
    const normalizedValue = kind === 'nola' ? importedNolaCodeKey(value) : utils.normalizeLookupKey(value);
    const date = utils.normalizeText(dateKey);
    if (!date || !Number.isFinite(Number(startMinutes)) || !kind || !normalizedValue) return;
    map.add(`${date}|${Number(startMinutes)}|${kind}:${normalizedValue}`);
  }

  function buildScheduleImportedSlotMap(rows = []) {
    const map = new Set();
    (rows || []).forEach((row) => {
      if(['manual_unlinked','approved_unlinked'].includes(row.match_method)&&!row.program_id&&!row.pledge_program_id&&!row.manual_match_program_id)return;
      const dateKey = utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '';
      const startMinutes = importedSlotMinute(row);
      if (!dateKey || !Number.isFinite(startMinutes)) return;
      addImportedSlotKey(map, dateKey, startMinutes, 'id', row.program_id || row.pledge_program_id || row.manual_match_program_id);
      addImportedSlotKey(map, dateKey, startMinutes, 'nola', row.nola_code || row.nola || row.program_nola);
      addImportedSlotKey(map, dateKey, startMinutes, 'title', row.matched_library_title || row.program_title || row.title || row.imported_program_title || row.name);
      addImportedSlotKey(map, dateKey, startMinutes, 'imported', row.imported_program_title || row.program_title || row.title || row.name);
    });
    return map;
  }

  function buildScheduleImportedHashSet(rows = []) {
    const set = new Set();
    (rows || []).forEach((row) => {
      if(['manual_unlinked','approved_unlinked'].includes(row.match_method)&&!row.program_id&&!row.pledge_program_id&&!row.manual_match_program_id)return;
      const hash = utils.normalizeText(row?.row_hash || row?.sourceAiringHash || '');
      if (hash) set.add(hash);
    });
    return set;
  }


  function placementHasImportedAiring(placement = {}, dateKey = '', startMinutes = null) {
    if (!placement || placement.isNonPledge) return false;

    // When loaded, the canonical report rows are authoritative for this exact program/date/time.
    // Do not let an obsolete source hash certify a conflicting library match.
    if (state.scheduleImportedAiringsLoadedAt && Array.isArray(state.scheduleImportedAiringsCache)) {
      return Boolean(currentImportedEvidenceForPlacement(placement,state.scheduleImportedAiringsCache));
    }

    // v0.22.15: green/imported status is ONLY for exact imported airing evidence.
    // Do not use importedFromReport by itself; that can mean the schedule was touched by an import,
    // not that this exact broadcast row has pledge data imported.
    const hashSet = state.scheduleImportedHashSet;
    const placementHash = utils.normalizeText(placement?.sourceAiringHash || '');
    if (placementHash && hashSet instanceof Set && hashSet.has(placementHash)) return true;

    const map = state.scheduleImportedSlotMap;
    if (!(map instanceof Set) || !map.size) return false;
    const row = getProgramRowById(placement.programId) || {};
    const date = utils.normalizeText(dateKey || placement.dateKey);
    const minutes = Number.isFinite(Number(startMinutes)) ? Number(startMinutes) : Number(placement.startMinutes || 0);
    if (!date || !Number.isFinite(minutes)) return false;
    const candidates = [
      ['id', placement.programId || derive.programId(row)],
      ['nola', placement.nolaCode || placement.nola || derive.nola(row)],
      ['title', placement.programTitle || derive.title(row)],
      // The slot map deliberately keeps the original imported title separately from the
      // library title. Exact day/time + imported title is valid airing evidence even when
      // a library match was corrected after the report was first loaded.
      ['imported', placement.programTitle || derive.title(row)]
    ];
    return candidates.some(([kind, value]) => {
      const normalizedValue = kind === 'nola' ? importedNolaCodeKey(value) : utils.normalizeLookupKey(value);
      return normalizedValue && map.has(`${date}|${minutes}|${kind}:${normalizedValue}`);
    });
  }

  function placementHasRecordedResult(placement = {}, dateKey = '', startMinutes = null) {
    return placementHasManualResult(placement) || placementHasImportedAiring(placement, dateKey, startMinutes);
  }

  async function ensureScheduleAiringHistoryLoaded() {
    if (state.scheduleAiringHistoryLoading || state.scheduleAiringHistoryLoaded) return;
    state.scheduleAiringHistoryLoading = true;
    try {
      const rows = await ensureScheduleImportedAiringsLoaded();
      state.scheduleAiringHistoryMap = buildScheduleAiringHistoryMap(rows || []);
      state.scheduleImportedSlotMap = buildScheduleImportedSlotMap(rows || []);
      state.scheduleImportedHashSet = buildScheduleImportedHashSet(rows || []);
      state.scheduleAiringHistoryLoaded = true;
    } catch (error) {
      console.warn('Could not load scheduler airing history.', error);
      state.scheduleAiringHistoryMap = {};
      state.scheduleImportedSlotMap = new Set();
      state.scheduleImportedHashSet = new Set();
      state.scheduleAiringHistoryLoaded = true;
    } finally {
      state.scheduleAiringHistoryLoading = false;
      if (getActiveSchedule()) {
        renderScheduleGrid();
        renderHomeDriveSummary();
      }
      if (els.scheduleProgramModal && !els.scheduleProgramModal.classList.contains('hidden')) renderProgramPicker({ evidenceOnly: true });
    }
  }

  function airDatesForScheduleRow(row = {}) {
    const map = state.scheduleAiringHistoryMap || {};
    const values = [];
    const id = derive.programId(row);
    const identity = utils.nolaIdentityKey(derive.nola(row),derive.title(row));
    [id ? 'id:'+id : '', identity ? 'identity:'+identity : ''].map(value=>utils.normalizeLookupKey(value)).filter(Boolean).forEach(key=>{
      (map[key] || []).forEach(date=>{if (!values.includes(date)) values.push(date);});
    });
    return values.sort().reverse();
  }

  function airDatesSummaryForScheduleRow(row = {}) {
    const dates = airDatesForScheduleRow(row);
    if (!dates.length) return state.scheduleAiringHistoryLoading ? 'Air dates: loading…' : !state.scheduleImportedAiringsLoadedAt ? 'Air dates: history unavailable' : 'Air dates: none known yet';
    const visible = dates.slice(0, 4).map((value) => utils.formatDate(value, value));
    const remainder = dates.length > visible.length ? ` +${dates.length - visible.length} more` : '';
    return `Air dates: ${visible.join(', ')}${remainder}`;
  }

  async function ensureScheduleImportedAiringsLoaded() {
    if (Array.isArray(state.scheduleImportedAiringsCache)) return state.scheduleImportedAiringsCache;
    if (state.scheduleImportedAiringsPromise) return state.scheduleImportedAiringsPromise;
    state.scheduleImportedAiringsPromise = (async () => {
      try {
        const rows = await App.data.fetchImportedAirings();
        state.scheduleImportedAiringsCache = Array.isArray(rows) ? rows : [];
        state.scheduleImportedAiringsLoadedAt = Date.now();
      } catch (error) {
        console.warn('Could not load imported airings for slot rescue.', error);
        state.scheduleImportedAiringsCache = [];
        state.scheduleImportedAiringsLoadedAt = 0;
      } finally {
        state.scheduleImportedAiringsPromise = null;
      }
      return state.scheduleImportedAiringsCache;
    })();
    return state.scheduleImportedAiringsPromise;
  }

  function scheduleImportedPlacementByHash(schedule = {}, rowHash = '') {
    const wanted = String(rowHash || '').trim();
    if (!wanted) return null;
    return (schedule?.placements || []).find((placement) => String(placement?.sourceAiringHash || '') === wanted) || null;
  }

  function scheduleImportedFundraiserKeys(schedule = {}) {
    const values = new Set();
    const metaKey = utils.normalizeText(schedule?.meta?.importedFundraiserKey);
    if (metaKey) values.add(metaKey.toLowerCase());
    (schedule?.placements || []).forEach((placement) => {
      const next = utils.normalizeText(placement?.importedFundraiserKey);
      if (next) values.add(next.toLowerCase());
    });
    return values;
  }

  function scheduleImportedPlacementFiles(schedule = {}) {
    return new Set((schedule?.placements || []).map((placement) => utils.normalizeLookupKey(placement?.sourceName || '')).filter(Boolean));
  }

  function rowDateWithinSchedule(dateKey = '', schedule = {}) {
    const normalized = utils.normalizeText(dateKey);
    if (!normalized || !schedule?.startDate || !schedule?.endDate) return false;
    return normalized >= utils.normalizeText(schedule.startDate) && normalized <= utils.normalizeText(schedule.endDate);
  }

  function importedRowBelongsToSchedule(row = {}, schedule = {}) {
    const rowDateKey = importedRowDateKey(row);
    if (!rowDateWithinSchedule(rowDateKey, schedule)) return false;
    const importedKeys = scheduleImportedFundraiserKeys(schedule);
    const rowKey = importedScheduleKey(row);
    if (rowKey && importedKeys.has(String(rowKey).toLowerCase())) return true;
    const placementFiles = scheduleImportedPlacementFiles(schedule);
    const rowFileKey = utils.normalizeLookupKey(row?.source_file_name || '');
    if (rowFileKey && placementFiles.has(rowFileKey)) return true;
    if (!importedKeys.size && !placementFiles.size) return true;
    const driveStart = utils.normalizeText(row?.drive_start_date || rowDateKey);
    const driveEnd = utils.normalizeText(row?.drive_end_date || rowDateKey || driveStart);
    if (driveStart && driveEnd && schedule?.startDate && schedule?.endDate) {
      const overlaps = driveStart <= utils.normalizeText(schedule.endDate) && driveEnd >= utils.normalizeText(schedule.startDate);
      if (overlaps) return true;
    }
    return false;
  }

  function scheduleRescueCacheKey(schedule = {}, slot = {}) {
    return `${utils.normalizeText(schedule?.id || 'draft')}|${utils.normalizeText(slot?.dateKey)}|${String(Number(slot?.minutes || 0) || 0)}`;
  }

  function placementLookupIdLabel(placement = {}) {
    return String(placement?.programId || '').trim();
  }

  function describeSlotRescueCandidate(row = {}, schedule = {}, slot = {}, sourceRow = null) {
    const lines = [];
    const rowDateKey = importedRowDateKey(row);
    const rowMinutes = importedRowStartMinutes(row);
    const nonSpecific = importedRowIsNonSpecific(row);
    const alreadyLinked = scheduleImportedPlacementByHash(schedule, row?.row_hash || '');
    const preparedPlacement = buildPlacementFromImportedAiring({ row, sourceRow, dateKey: slot.dateKey, startMinutes: slot.minutes });
    const exactPlacement = buildPlacementFromImportedAiring({ row, sourceRow, dateKey: rowDateKey, startMinutes: rowMinutes });
    const importedKey = importedScheduleKey(row);
    const conflicting = exactPlacement
      ? (schedule?.placements || []).find((placement) => placement?.importedFromReport && placementSignature(placement, importedKey) === placementSignature(exactPlacement, importedKey) && String(placement?.sourceAiringHash || '') !== String(row?.row_hash || ''))
      : null;
    const fallbackOnly = !String(row?.pledge_program_id || row?.program_id || '').trim() && !derive.programId(sourceRow);
    const reasonSummary = nonSpecific
      ? 'Excluded as non-specific.'
      : (alreadyLinked
        ? `Currently linked to ${slotLabel(alreadyLinked.dateKey, alreadyLinked.startMinutes)}.`
        : 'Imported row exists, but no current calendar placement is linked to it.');
    if (nonSpecific) lines.push('This imported airing is classified as non-specific, so the normal importer excludes it from the schedule.');
    if (!rowDateKey) lines.push('The imported row does not have a usable date key.');
    if (!Number.isFinite(rowMinutes)) lines.push('The imported row does not have a usable start time.');
    if (!importedPlacementTitle(row, sourceRow)) lines.push('The imported row does not have a usable title for scheduling.');
    if (Number.isFinite(rowMinutes) && rowDateKey === slot?.dateKey && rowMinutes !== Number(slot?.minutes || 0)) {
      const delta = Math.abs(rowMinutes - Number(slot?.minutes || 0));
      lines.push(`The imported report time is ${utils.minutesToLabel(rowMinutes)}, which is ${delta} minute${delta === 1 ? '' : 's'} away from this slot.`);
    }
    if (alreadyLinked) lines.push(`This exact imported row hash is already attached to ${slotLabel(alreadyLinked.dateKey, alreadyLinked.startMinutes)}.`);
    if (conflicting) lines.push(`Another imported placement already occupies the same importer signature at ${slotLabel(conflicting.dateKey, conflicting.startMinutes)}.`);
    if (fallbackOnly) lines.push('It does not have a clean current library hit, so recovery uses the imported title fallback.');
    if (!lines.length && preparedPlacement) lines.push('This imported airing should be scheduleable, but the current schedule is not using it.');
    return {
      reasonSummary,
      lines,
      canPlace: Boolean(preparedPlacement) && !nonSpecific,
      alreadyLinked,
      fallbackOnly
    };
  }

  function buildSlotRescueCandidates(rows = [], schedule = {}, slot = {}) {
    const targetMinutes = Number(slot?.minutes || 0);
    const candidates = (Array.isArray(rows) ? rows : [])
      .filter((row) => importedRowBelongsToSchedule(row, schedule))
      .filter((row) => importedRowDateKey(row) === utils.normalizeText(slot?.dateKey || ''))
      .map((row) => {
        const rowMinutes = importedRowStartMinutes(row);
        if (!Number.isFinite(rowMinutes)) return null;
        const timeDelta = Math.abs(rowMinutes - targetMinutes);
        if (timeDelta > 60) return null;
        const sourceRow = importedRowIsNonSpecific(row) ? null : findProgramRowForImportedAiring(row);
        const title = importedPlacementTitle(row, sourceRow) || utils.normalizeText(row?.imported_program_title || row?.program_title || row?.title || row?.name || 'Untitled import');
        const matchLabel = timeDelta === 0 ? 'Exact imported day/time match' : `Same day, ${timeDelta} minute${timeDelta === 1 ? '' : 's'} off`;
        const diagnosis = describeSlotRescueCandidate(row, schedule, slot, sourceRow);
        return {
          row,
          sourceRow,
          title,
          timeDelta,
          matchLabel,
          diagnostics: diagnosis,
          dollars: Number(row?.dollars || 0) || 0,
          nola: utils.firstNonEmpty(row?.nola_code, row?.nola, row?.program_nola, ''),
          sourceFile: utils.normalizeText(row?.source_file_name || row?.sourceName || ''),
          currentTimeLabel: Number.isFinite(rowMinutes) ? utils.minutesToLabel(rowMinutes) : 'Unknown time'
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (a.timeDelta !== b.timeDelta) return a.timeDelta - b.timeDelta;
        if (a.diagnostics.canPlace !== b.diagnostics.canPlace) return a.diagnostics.canPlace ? -1 : 1;
        if (b.dollars !== a.dollars) return b.dollars - a.dollars;
        return utils.compareText(a.title, b.title);
      });
    const seen = new Set();
    return candidates.filter((entry) => {
      const key = `${utils.normalizeLookupKey(entry.title)}|${entry.currentTimeLabel}|${utils.normalizeText(entry.row?.row_hash || '')}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 8);
  }

  async function ensureScheduleSlotRescueLoaded(schedule = {}, slot = {}) {
    const cacheKey = scheduleRescueCacheKey(schedule, slot);
    state.scheduleSlotRescueCache = state.scheduleSlotRescueCache || {};
    const existing = state.scheduleSlotRescueCache[cacheKey];
    if (existing?.loading || existing?.loaded) return existing;
    state.scheduleSlotRescueCache[cacheKey] = { loading: true, loaded: false, error: '', candidates: [] };
    try {
      const rows = await ensureScheduleImportedAiringsLoaded();
      state.scheduleSlotRescueCache[cacheKey] = {
        loading: false,
        loaded: true,
        error: '',
        candidates: buildSlotRescueCandidates(rows, schedule, slot)
      };
    } catch (error) {
      state.scheduleSlotRescueCache[cacheKey] = {
        loading: false,
        loaded: true,
        error: error?.message || 'Could not inspect imported airings for this slot.',
        candidates: []
      };
    }
    refreshSelectedSlotRescue();
    return state.scheduleSlotRescueCache[cacheKey];
  }

  function renderScheduleSlotRescue(schedule = {}, slot = {}, currentPlacement = null, editable = false) {
    if (!els.scheduleSlotRescue) return;
    if (currentPlacement || !editable) {
      els.scheduleSlotRescue.className = 'schedule-slot-rescue hidden';
      els.scheduleSlotRescue.innerHTML = '';
      return;
    }
    const cacheKey = scheduleRescueCacheKey(schedule, slot);
    state.scheduleSlotRescueCache = state.scheduleSlotRescueCache || {};
    const entry = state.scheduleSlotRescueCache[cacheKey];
    if (!entry) {
      els.scheduleSlotRescue.className = 'schedule-slot-rescue';
      els.scheduleSlotRescue.innerHTML = '<div class="schedule-hint">Checking imported report rows for this empty slot…</div>';
      void ensureScheduleSlotRescueLoaded(schedule, slot);
      return;
    }
    if (entry.loading) {
      els.scheduleSlotRescue.className = 'schedule-slot-rescue';
      els.scheduleSlotRescue.innerHTML = '<div class="schedule-hint">Checking imported report rows for this empty slot…</div>';
      return;
    }
    if (entry.error) {
      els.scheduleSlotRescue.className = 'schedule-slot-rescue';
      els.scheduleSlotRescue.innerHTML = `<div class="schedule-hint">${utils.escapeHtml(entry.error)}</div>`;
      return;
    }
    if (!entry.candidates?.length) {
      els.scheduleSlotRescue.className = 'schedule-slot-rescue';
      els.scheduleSlotRescue.innerHTML = '<div class="schedule-hint">No imported report rows matched this day/time closely enough to rescue.</div>';
      return;
    }
    els.scheduleSlotRescue.className = 'schedule-slot-rescue';
    els.scheduleSlotRescue.innerHTML = `
      <div class="schedule-slot-rescue-header">Possible imported matches for this empty slot</div>
      <div class="schedule-slot-rescue-list">${entry.candidates.map((candidate) => `
        <article class="schedule-slot-rescue-card ${candidate.diagnostics.canPlace ? '' : 'blocked'}">
          <div class="schedule-slot-rescue-main">
            <div class="schedule-slot-rescue-title-row">
              <strong>${utils.escapeHtml(candidate.title || 'Untitled import')}</strong>
              <span class="schedule-slot-rescue-chip">${utils.escapeHtml(candidate.matchLabel)}</span>
            </div>
            <div class="schedule-slot-rescue-meta">Imported ${utils.escapeHtml(candidate.currentTimeLabel)} · ${utils.escapeHtml(candidate.nola || 'No NOLA')} · ${utils.escapeHtml(utils.formatMoney(candidate.dollars || 0))}</div>
            <div class="schedule-slot-rescue-meta">${utils.escapeHtml(candidate.diagnostics.reasonSummary)}${candidate.sourceFile ? ` Source: ${utils.escapeHtml(candidate.sourceFile)}` : ''}</div>
            <div class="schedule-slot-rescue-detail hidden" data-rescue-detail="${utils.escapeHtml(String(candidate.row?.row_hash || ''))}">
              <ul>${candidate.diagnostics.lines.map((line) => `<li>${utils.escapeHtml(line)}</li>`).join('')}</ul>
            </div>
          </div>
          <div class="schedule-slot-rescue-actions">
            <button type="button" class="ghost tiny-button" data-rescue-toggle="${utils.escapeHtml(String(candidate.row?.row_hash || ''))}">View why missing</button>
            <button type="button" class="primary tiny-button" data-rescue-place="${utils.escapeHtml(String(candidate.row?.row_hash || ''))}" ${candidate.diagnostics.canPlace ? '' : 'disabled'}>${candidate.diagnostics.alreadyLinked ? 'Move here' : 'Place here'}</button>
          </div>
        </article>
      `).join('')}</div>
    `;
  }

  async function rescueImportedRowToSelectedSlot(rowHash = '') {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to rescue imported programs.', 'bad'); return false; }
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    if (!schedule || !slot || !rowHash) return false;
    const cacheKey = scheduleRescueCacheKey(schedule, slot);
    const entry = state.scheduleSlotRescueCache?.[cacheKey];
    const candidate = entry?.candidates?.find((item) => String(item?.row?.row_hash || '') === String(rowHash || '')) || null;
    const row = candidate?.row;
    if (!row) {
      showScheduleModalWarning('That imported row is not available anymore for slot rescue.', 'warn');
      return false;
    }
    const sourceRow = candidate?.sourceRow || (importedRowIsNonSpecific(row) ? null : findProgramRowForImportedAiring(row));
    const placement = buildPlacementFromImportedAiring({ row, sourceRow, dateKey: slot.dateKey, startMinutes: Number(slot.minutes || 0) });
    if (!placement || importedRowIsNonSpecific(row)) {
      showScheduleModalWarning('That imported row cannot be placed in the schedule as-is.', 'bad');
      return false;
    }
    const existingSlotPlacement = findPlacementForSlot(schedule, slot.key);
    const existingHashPlacement = scheduleImportedPlacementByHash(schedule, rowHash);
    if (existingSlotPlacement) {
      showScheduleModalWarning(`That slot already contains ${existingSlotPlacement.programTitle}. Imported-row rescue will not replace it. Remove the scheduled block first (open it and choose Remove from schedule, or use Admin right-click → Delete scheduled block).`, 'bad');
      return false;
    }
    if (existingHashPlacement) {
      showScheduleModalWarning(`That imported airing is already scheduled as ${existingHashPlacement.programTitle}. It was not moved or duplicated.`, 'warn');
      return false;
    }
    recordScheduleUndo(schedule, `place imported airing ${placement.programTitle}`);
    schedule.placements.push(placement);
    state.scheduleSlotRescueCache = {};
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    closeScheduleModal();
    setNotice(`${existingHashPlacement ? 'Moved' : 'Placed'} imported airing ${placement.programTitle} at ${slotLabel(slot.dateKey, slot.minutes)}. ${state.scheduleSyncMessage}`.trim());
    return true;
  }

  function scheduleEntryHasAired(row) {
    return filters.rowHasAired(row);
  }

  function scheduleEntryPassesExtraFilters(row, slotDateKey, usingNonPledge = false, evidence = null) {
    if (!row) return false;
    const targetYear = scheduleSlotYear(slotDateKey) || scheduleSlotYear(getActiveSchedule()?.startDate || '') || new Date().getFullYear();
    const baseMatch = filters.rowMatchesScheduleFilters(row, {
      unairedOnly: !usingNonPledge && state.scheduleFilterUnaired,
      rightsStartYear: state.scheduleFilterRightsStartYear ? targetYear : null,
      topEarner: !usingNonPledge && state.scheduleFilterTopEarner,
      topEarnerThreshold: 500
    });
    if (!baseMatch) return false;
    if (!usingNonPledge && state.scheduleFilterNewThisFundraiser && scheduleAdvisorCurrentFundraiserUses(row, getActiveSchedule(), evidence) > 0) return false;
    return true;
  }

  function scheduleLookupEntries(usingNonPledge = false) {
    const sourceRows = usingNonPledge ? (state.nonPledgeRows || []) : (state.rawRows || []);
    const bucket = usingNonPledge ? 'nonPledge' : 'pledge';
    const cached = cachedScheduleLookup[bucket];
    if (cached?.source === sourceRows) return cached.entries;
    const collapsedRows = filters.collapseRows(sourceRows || [], { statusPreference: usingNonPledge ? 'all' : 'active' });
    const seen = new Set();
    const entries = (collapsedRows || [])
      .filter((row) => usingNonPledge || derive.isActive(row))
      .map((row, index) => {
        const title = utils.normalizeText(derive.title(row));
        const nola = utils.normalizeText(derive.nola(row));
        const topic = utils.normalizeText(derive.topicPrimary(row));
        const titleKey = utils.normalizeLookupKey(title);
        const nolaKey = utils.normalizeLookupKey(nola);
        const topicKey = utils.normalizeLookupKey(topic);
        const programId = scheduleRowLookupId(row);
        const identityKey = utils.nolaIdentityKey(nola, title) || '';
        const dedupeKey = programId || identityKey || `${titleKey}|${nolaKey}|${topicKey}|${index}`;
        return { row, title, nola, topic, titleKey, nolaKey, topicKey, dedupeKey };
      })
      .filter((entry) => entry.titleKey || entry.nolaKey)
      .filter((entry) => {
        if (seen.has(entry.dedupeKey)) return false;
        seen.add(entry.dedupeKey);
        return true;
      });
    cachedScheduleLookup[bucket] = { source: sourceRows, entries };
    return entries;
  }

  function populateScheduleTopicSelect() {
    if (!els.scheduleProgramTopicSelect) return;
    const values = filters.canonicalOptionEntries(scheduleLookupEntries(Boolean(state.scheduleNonPledgeMode)).map((entry) => entry.topic).filter(Boolean));
    els.scheduleProgramTopicSelect.innerHTML = ['<option value="">All topics</option>', ...values.map((value) => `<option value="${utils.escapeHtml(value.value)}">${utils.escapeHtml(value.label)}</option>`)].join('');
    els.scheduleProgramTopicSelect.value = state.scheduleProgramTopicFilter || '';
  }

  function scheduleProgramMatches(query, topicFilter, slotDateKey, advisorEvidence = null) {
    const text = utils.normalizeLookupKey(query || '');
    const searchTokens = text ? text.split(/\s+/).filter(Boolean) : [];
    const topicKey = utils.normalizeLookupKey(topicFilter || '');
    const hasTopic = Boolean(topicKey);
    const hasSearch = searchTokens.length > 0 && text.length >= scheduleSearchMinChars();
    const usingNonPledge = Boolean(state.scheduleNonPledgeMode);
    const hasExtraFilters = Boolean(state.scheduleFilterUnaired || state.scheduleFilterRightsStartYear || state.scheduleFilterTopEarner || state.scheduleFilterNewThisFundraiser);
    if (!hasTopic && !hasSearch && !hasExtraFilters) return [];
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot || { dateKey: slotDateKey, minutes: 0 };
    const decorated = scheduleLookupEntries(usingNonPledge)
      .filter((entry) => {
        if (!hasTopic) return true;
        return entry.topicKey === topicKey;
      })
      .filter((entry) => {
        if (!hasSearch) return true;
        const haystack = `${entry.titleKey} ${entry.nolaKey}`.trim();
        return searchTokens.every((token) => haystack.includes(token));
      })
      .filter((entry) => scheduleEntryPassesExtraFilters(entry.row, slotDateKey, usingNonPledge, advisorEvidence))
      .map((entry) => {
        let fit = null;
        if (!usingNonPledge && schedule && slot) {
          try {
            fit = scheduleAdvisorProgramFit(entry.row, schedule, slot, advisorEvidence);
          } catch (error) {
            console.warn('Best Fit scoring skipped one title.', derive.title(entry.row), error);
          }
        }
        return {
          row: entry.row,
          rights: rightsCheckForDate(entry.row, slotDateKey),
          isNonPledge: usingNonPledge,
          fit
        };
      });
    return decorated
      .sort((a, b) => {
        if (a.rights.ok !== b.rights.ok) return a.rights.ok ? -1 : 1;
        if (!usingNonPledge && Number(b.fit?.evidenceTier || 0) !== Number(a.fit?.evidenceTier || 0)) return Number(b.fit?.evidenceTier || 0) - Number(a.fit?.evidenceTier || 0);
        if (!usingNonPledge && Number(b.fit?.rawScore || 0) !== Number(a.fit?.rawScore || 0)) return Number(b.fit?.rawScore || 0) - Number(a.fit?.rawScore || 0);
        return utils.compareText(derive.title(a.row), derive.title(b.row));
      })
      .slice(0, hasTopic ? 120 : 60);
  }

  function ensureScheduleModalState(slot) {
    state.selectedScheduleSlot = slot;
    state.scheduleProgramQuery = '';
    state.scheduleProgramTopicFilter = '';
    state.scheduleFilterUnaired = false;
    state.scheduleFilterRightsStartYear = false;
    state.scheduleFilterTopEarner = false;
    state.scheduleFilterNewThisFundraiser = false;
    showScheduleModalWarning('', '');
    const schedule = getActiveSchedule();
    const placement = slot && schedule ? findPlacementForSlot(schedule, slot.key) : null;
    state.selectedScheduleProgram = placement && !isPlaceholderPlacement(placement) ? placement.programId : null;
    if (isPlaceholderPlacement(placement)) state.scheduleProgramQuery = placeholderTitle(placement);
    state.scheduleNonPledgeMode = Boolean(placement?.isNonPledge && !isPlaceholderPlacement(placement));
  }

  function scheduleModalCard() {
    return els.scheduleProgramModal?.querySelector('.schedule-modal-card') || null;
  }

  function clampScheduleModalPosition(left, top, card = scheduleModalCard()) {
    if (!card) return { left, top };
    const rect = card.getBoundingClientRect();
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
    const maxTop = Math.max(margin, window.innerHeight - Math.min(rect.height, window.innerHeight - (margin * 2)) - margin);
    return {
      left: Math.max(margin, Math.min(Number(left) || margin, maxLeft)),
      top: Math.max(margin, Math.min(Number(top) || margin, maxTop))
    };
  }

  function keepScheduleModalInViewport() {
    const card = scheduleModalCard();
    if (!card || !card.classList.contains('schedule-modal-dragged')) return;
    const rect = card.getBoundingClientRect();
    const next = clampScheduleModalPosition(rect.left, rect.top, card);
    card.style.left = `${next.left}px`;
    card.style.top = `${next.top}px`;
  }

  function startScheduleModalDrag(event) {
    if (event.button !== undefined && event.button !== 0) return;
    const header = event.currentTarget;
    if (!header || event.target.closest('button, input, select, textarea, a, label')) return;
    const card = scheduleModalCard();
    if (!card) return;
    const rect = card.getBoundingClientRect();
    card.classList.add('schedule-modal-dragged');
    card.style.left = `${rect.left}px`;
    card.style.top = `${rect.top}px`;
    scheduleModalDrag.active = true;
    scheduleModalDrag.pointerId = event.pointerId ?? null;
    scheduleModalDrag.offsetX = event.clientX - rect.left;
    scheduleModalDrag.offsetY = event.clientY - rect.top;
    header.setPointerCapture?.(event.pointerId);
    document.body.classList.add('schedule-modal-dragging');
    event.preventDefault();
  }

  function handleScheduleModalDrag(event) {
    if (!scheduleModalDrag.active) return;
    if (scheduleModalDrag.pointerId !== null && event.pointerId !== undefined && event.pointerId !== scheduleModalDrag.pointerId) return;
    const card = scheduleModalCard();
    if (!card) return;
    const next = clampScheduleModalPosition(
      event.clientX - scheduleModalDrag.offsetX,
      event.clientY - scheduleModalDrag.offsetY,
      card
    );
    card.style.left = `${next.left}px`;
    card.style.top = `${next.top}px`;
    event.preventDefault();
  }

  function stopScheduleModalDrag(event = null) {
    if (!scheduleModalDrag.active) return;
    if (event && scheduleModalDrag.pointerId !== null && event.pointerId !== undefined && event.pointerId !== scheduleModalDrag.pointerId) return;
    scheduleModalDrag.active = false;
    scheduleModalDrag.pointerId = null;
    document.body.classList.remove('schedule-modal-dragging');
    keepScheduleModalInViewport();
  }

  function openScheduleModal(slot) {
    window.clearTimeout(scheduleProgramSearchTimer);
    ensureScheduleModalState(slot);
    renderProgramPicker();
    els.scheduleProgramModal?.classList.remove('hidden');
    els.scheduleProgramBackdrop?.classList.remove('hidden');
    document.body.classList.add('modal-open');
    setupScheduleAdvisorMasonry();
    window.requestAnimationFrame(keepScheduleModalInViewport);
    window.setTimeout(() => { if (els.scheduleProgramSearch && !els.scheduleProgramSearch.disabled) { els.scheduleProgramSearch.focus(); els.scheduleProgramSearch.select?.(); } }, 0);
  }

  function closeScheduleModal() {
    window.clearTimeout(scheduleProgramSearchTimer);
    clearScheduleAdvisorMasonry();
    els.scheduleProgramModal?.classList.add('hidden');
    els.scheduleProgramBackdrop?.classList.add('hidden');
    document.body.classList.remove('modal-open');
  }

  function renderScheduleList() {
    const orderedSchedules = sortSchedulesNewestFirst(state.schedules || []);
    const selected = state.activeScheduleId || '';
    const rangeCounts = new Map();
    const metrics = new Map();

    orderedSchedules.forEach((schedule) => {
      const rangeKey = `${utils.normalizeText(schedule.startDate)}|${utils.normalizeText(schedule.endDate)}`;
      if (rangeKey !== '|') rangeCounts.set(rangeKey, (rangeCounts.get(rangeKey) || 0) + 1);
      metrics.set(schedule.id, {
        spanInfo: getScheduleDateSpanInfo(schedule),
        placementCount: Array.isArray(schedule.placements) ? schedule.placements.length : 0,
        totalRaised: scheduleGrandTotal(schedule),
        rangeKey
      });
    });

    const deleteOptionHtml = canScheduleEdit() && selected
      ? [
          '<option value="" disabled>──────────</option>',
          `<option value="${DELETE_ACTIVE_SCHEDULE_OPTION}">DELETE CURRENT FUNDRAISER…</option>`
        ]
      : [];

    const scheduleOptionsHtml = ['<option value="">Select fundraiser…</option>'].concat(deleteOptionHtml, orderedSchedules.map((schedule) => {
      const info = metrics.get(schedule.id) || {};
      const spanInfo = info.spanInfo || getScheduleDateSpanInfo(schedule);
      const placementCount = Number(info.placementCount || 0);
      const totalRaised = Number(info.totalRaised || 0);
      const sameRangeCount = Number(rangeCounts.get(info.rangeKey) || 0);
      const selectedAttr = schedule.id === selected ? ' selected' : '';
      const invalidSuffix = spanInfo.ok ? '' : ' · INVALID DATE RANGE';
      const duplicateSuffix = sameRangeCount > 1 ? ' · DUPLICATE DATES' : '';
      return `<option value="${utils.escapeHtml(schedule.id)}"${selectedAttr}>${utils.escapeHtml(`${schedule.title} · ${utils.formatDate(schedule.startDate)} – ${utils.formatDate(schedule.endDate)} · ${placementCount} blocks · ${utils.formatMoney(totalRaised)}${invalidSuffix}${duplicateSuffix}`)}</option>`;
    })).join('');

    if (els.scheduleDesktopSelect) {
      els.scheduleDesktopSelect.innerHTML = scheduleOptionsHtml;
      els.scheduleDesktopSelect.value = selected;
    }
    if (els.scheduleMobileSelect) {
      els.scheduleMobileSelect.innerHTML = scheduleOptionsHtml;
      els.scheduleMobileSelect.value = selected;
    }

    if (!els.scheduleList) {
      if (els.scheduleSummary) els.scheduleSummary.textContent = state.scheduleSyncMessage || (orderedSchedules.length ? `${orderedSchedules.length} fundraiser calendars ready.` : '0 fundraiser calendars yet.');
      if (els.scheduleMobileSummary) els.scheduleMobileSummary.textContent = state.scheduleSyncMessage || (orderedSchedules.length ? `${orderedSchedules.length} fundraiser calendars ready.` : '0 fundraiser calendars yet.');
      return;
    }

    if (!orderedSchedules.length) {
      els.scheduleList.innerHTML = '<div class="schedule-list-empty">No fundraiser calendars yet. Build one below.</div>';
      if (els.scheduleSummary) els.scheduleSummary.textContent = state.scheduleSyncMessage || '0 fundraiser calendars yet.';
      if (els.scheduleMobileSummary) els.scheduleMobileSummary.textContent = state.scheduleSyncMessage || '0 fundraiser calendars yet.';
      return;
    }

    els.scheduleList.innerHTML = orderedSchedules.map((schedule) => {
      const info = metrics.get(schedule.id) || {};
      const spanInfo = info.spanInfo || getScheduleDateSpanInfo(schedule);
      const active = schedule.id === state.activeScheduleId;
      const placementCount = Number(info.placementCount || 0);
      const totalRaised = Number(info.totalRaised || 0);
      const sameRangeCount = Number(rangeCounts.get(info.rangeKey) || 0);
      const duplicateSuffix = sameRangeCount > 1 ? ' · DUPLICATE DATES' : '';
      return `
        <div class="schedule-list-item ${active ? 'active' : ''}${spanInfo.ok ? '' : ' invalid'}">
          <button type="button" class="schedule-list-open" data-schedule-id="${utils.escapeHtml(schedule.id)}" ${spanInfo.ok ? '' : 'data-invalid-schedule="true"'}>
            <span class="schedule-list-title">${utils.escapeHtml(schedule.title)}</span>
            <span class="schedule-list-meta">${utils.escapeHtml(utils.formatDate(schedule.startDate))} – ${utils.escapeHtml(utils.formatDate(schedule.endDate))} · ${placementCount} blocks · ${utils.escapeHtml(utils.formatMoney(totalRaised))}${spanInfo.ok ? '' : ' · INVALID DATE RANGE'}${duplicateSuffix}</span>
          </button>
          ${canScheduleEdit() ? `<button type="button" class="ghost tiny-button" data-delete-schedule-id="${utils.escapeHtml(schedule.id)}">Delete</button>` : ''}
        </div>
      `;
    }).join('');

    if (els.scheduleSummary) els.scheduleSummary.textContent = state.scheduleSyncMessage || `${orderedSchedules.length} fundraiser calendars ready.`;
    if (els.scheduleMobileSummary) els.scheduleMobileSummary.textContent = state.scheduleSyncMessage || `${orderedSchedules.length} fundraiser calendars ready.`;
  }

  function activateScheduleById(scheduleId, { focusCalendar = false } = {}) {
    const nextSchedule = state.schedules.find((item) => item.id === scheduleId) || null;
    if (!nextSchedule) return false;
    state.activeScheduleId = nextSchedule.id;
    const spanInfo = getScheduleDateSpanInfo(nextSchedule);
    if (spanInfo.ok) applyScheduleToView(nextSchedule);
    if (focusCalendar) {
      const schedulingPane = document.querySelector('[data-workspace-pane="scheduling"]');
      if (schedulingPane) schedulingPane.dataset.mobileMode = 'calendar';
    }
    renderAll();
    App.app?.ensureMobileModeControls?.();
    if (!spanInfo.ok) setNotice(spanInfo.reason, 'warn');
    return spanInfo.ok;
  }

  function resetToNewScheduleDraft() {
    state.activeScheduleId = '';
    state.selectedScheduleSlot = null;
    state.selectedScheduleProgram = null;
    state.scheduleDraft = {
      title: '',
      startDate: '',
      endDate: '',
      dayStartHour: constants.DEFAULT_DAY_START_HOUR,
      dayEndHour: constants.DEFAULT_DAY_END_HOUR,
      dayStartMinutes: constants.DEFAULT_DAY_START_MINUTES,
      dayEndMinutes: constants.DEFAULT_DAY_END_MINUTES,
      onlineDollars: 0,
      mailDollars: 0,
      goalDollars: 0
    };
    state.scheduleView.dayStartMinutes = constants.DEFAULT_DAY_START_MINUTES;
    state.scheduleView.dayEndMinutes = preferredVisibleEndMinutes(constants.DEFAULT_DAY_START_MINUTES, constants.DEFAULT_DAY_END_MINUTES);
    state.scheduleView.dayStartHour = constants.DEFAULT_DAY_START_HOUR;
    state.scheduleView.dayEndHour = Math.floor(state.scheduleView.dayEndMinutes / 60);
    renderAll();
    App.app?.ensureMobileModeControls?.();
    const setup = document.getElementById('schedule-setup-panel');
    if (setup) setup.open = true;
    els.fundraiserTitleInput?.focus();
  }

  function mailTrackingState(schedule={}) {
    const explicit=schedule.mailTracked??schedule.meta?.mailTracked;
    if(Number(schedule.mailDollars||0)>0)return true;
    if(explicit!=null)return Boolean(explicit);
    return schedule.endDate&&schedule.endDate<utils.dateKeyFromDate(new Date())?false:null;
  }
  function renderScheduleForm() {
    if (!els.scheduleForm) return;
    const editable = canScheduleEdit();
    els.fundraiserTitleInput.value = state.scheduleDraft.title || '';
    els.fundraiserStartInput.value = state.scheduleDraft.startDate || '';
    els.fundraiserEndInput.value = state.scheduleDraft.endDate || '';
    if (els.fundraiserOnlineInput) els.fundraiserOnlineInput.value = Number(state.scheduleDraft.onlineDollars || 0) || 0;
    if (els.fundraiserMailInput) { const tracked=mailTrackingState(getActiveSchedule()||state.scheduleDraft); els.fundraiserMailInput.value=tracked===true?String(Number(state.scheduleDraft.mailDollars||0)||0):''; els.fundraiserMailInput.placeholder=tracked===false?'N/A':'Enter amount'; }
    if (els.fundraiserGoalInput) els.fundraiserGoalInput.value = Number(state.scheduleDraft.goalDollars || 0) || 0;
    const schedule = getActiveSchedule();
    if (schedule) void ensureScheduleImportedTotals(schedule);
    const working = schedule || state.scheduleDraft || {};
    const broadcast = scheduleBroadcastTotal(working);
    const imported = scheduleImportedAiringTotal(working);
    const importedProgramSpecific = scheduleImportedProgramSpecificTotal(working);
    const importedNonSpecific = scheduleImportedNonSpecificTotal(working);
    const diff = scheduleBroadcastDifference(working);
    const importedPledges = schedulePledgesTotal(working);
    if (els.fundraiserBroadcastTotal) els.fundraiserBroadcastTotal.value = utils.formatMoney(broadcast);
    if (els.fundraiserPledgesTotal) els.fundraiserPledgesTotal.value = utils.formatCount(importedPledges);
    if (els.fundraiserImportTotal) els.fundraiserImportTotal.value = utils.formatMoney(imported);
    if (els.fundraiserImportDifference) els.fundraiserImportDifference.value = utils.formatMoney(diff);
    if (els.fundraiserNonSpecificTotal) els.fundraiserNonSpecificTotal.value = utils.formatMoney(importedNonSpecific);
    if (els.fundraiserGrandTotal) els.fundraiserGrandTotal.value = utils.formatMoney(scheduleGrandTotal(working));
    const goalDifference = scheduleGoalDifference(working);
    if (els.fundraiserGoalDifference) {
      els.fundraiserGoalDifference.value = utils.formatMoney(goalDifference);
      applyGoalDifferenceClass(els.fundraiserGoalDifference, goalDifference);
    }
    renderHomeDriveSummary();
    if (els.fundraiserBroadcastDiagnostic) {
      const show = imported > 0;
      const mismatch = show && Math.abs(diff) >= 0.01;
      els.fundraiserBroadcastDiagnostic.classList.toggle('hidden', !show);
      els.fundraiserBroadcastDiagnostic.innerHTML = show
        ? `${imported > 0 ? `<span class="diag-chip">Import total ${utils.escapeHtml(utils.formatMoney(imported))}</span>` : ''}${importedProgramSpecific > 0 ? `<span class="diag-chip">Program-specific ${utils.escapeHtml(utils.formatMoney(importedProgramSpecific))}</span>` : ''}${importedNonSpecific > 0 ? `<span class="diag-chip">Non-specific ${utils.escapeHtml(utils.formatMoney(importedNonSpecific))}</span>` : ''}${importedPledges > 0 ? `<span class="diag-chip">Pledges ${utils.escapeHtml(utils.formatCount(importedPledges))}</span>` : ''}${mismatch ? `<span class="diag-chip warn">Difference ${utils.escapeHtml(utils.formatMoney(diff))}</span>` : ''}`
        : '';
    }
    const setup = document.getElementById('schedule-setup-panel');
    if (setup && setup.dataset.activeId !== String(schedule?.id || '')) {
      setup.dataset.activeId = String(schedule?.id || '');
      setup.open = !schedule;
    }
    const financeWarning = document.getElementById('schedule-finance-warning');
    if (financeWarning) {
      const mismatch = imported > 0 && Math.abs(diff) >= 0.01;
      financeWarning.hidden = !mismatch;
      financeWarning.textContent = mismatch ? 'Import difference: ' + utils.formatMoney(diff) : '';
    }
    const builderTitle = document.getElementById('schedule-builder-title');
    if (builderTitle) builderTitle.textContent = working.title || state.scheduleDraft.title || 'New fundraiser';
    [['schedule-performance-report','reports.html?report=fundraiser&fundraiser='],['schedule-strategy-report','programming-strategy.html?fundraiser=']].forEach(([id,prefix]) => {
      const link = document.getElementById(id);
      if (!link) return;
      link.style.display = schedule?.id ? 'inline-flex' : 'none';
      if (schedule?.id) link.href = prefix + encodeURIComponent(schedule.id);
    });
    if (els.scheduleGenerateButton) {
      els.scheduleGenerateButton.textContent = schedule ? 'Save fundraiser' : 'Build blank calendar';
      els.scheduleGenerateButton.title = schedule
        ? 'Save changes to the open fundraiser. This will not create a duplicate.'
        : 'Create a new blank fundraiser calendar from the title and dates above.';
    }
    [els.fundraiserTitleInput, els.fundraiserStartInput, els.fundraiserEndInput, els.fundraiserOnlineInput, els.fundraiserMailInput, els.fundraiserGoalInput, els.scheduleGenerateButton].forEach((el) => { if (el) el.disabled = !editable; });
    if (els.newScheduleButton) els.newScheduleButton.classList.toggle('hidden', !editable);
  }

  function placementHeight(lengthMinutes, slotHeight) {
    const slots = Math.max(1, Math.ceil((Number(lengthMinutes) || 30) / constants.DEFAULT_SLOT_MINUTES));
    const px = Math.max(2, (slots * slotHeight) - 2);
    return `${px}px`;
  }

  function rightsCheckForDate(row, dateKey) {
    const start = derive.rightsBegin(row);
    const end = derive.rightsEnd(row);
    if (!dateKey) return { ok: true, reason: '' };
    if (start && `${dateKey}` < `${start}`) {
      return { ok: false, reason: `Rights begin ${utils.formatDate(start)}. Cannot schedule on ${utils.formatDate(dateKey)}.` };
    }
    if (end && `${dateKey}` > `${end}`) {
      return { ok: false, reason: `Rights expired ${utils.formatDate(end)}. Cannot schedule on ${utils.formatDate(dateKey)}.` };
    }
    return { ok: true, reason: '' };
  }

  function timingValue(row, keys = []) {
    for (const key of keys) {
      const value = row?.[key];
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return numeric;
      if (value === 0) return 0;
    }
    return null;
  }

  function timingRowSummary(row = {}) {
    const segment = Number(utils.firstNonEmpty(row.segment_number, row.slot_number));
    const actLabel = Number.isFinite(segment) && segment > 0 ? `Act ${segment}` : 'Act';
    const actSeconds = timingValue(row, ['program_segment_length_seconds', 'segment_seconds', 'act_seconds']);
    const breakSeconds = timingValue(row, ['pledge_break_seconds', 'break_length_seconds', 'break_seconds']);
    const localCutinSeconds = timingValue(row, ['local_cutin_seconds', 'local_cutin', 'local_cutin_length_seconds']);
    const parts = [actLabel];
    if (Number.isFinite(actSeconds)) parts.push(`Program ${utils.formatSeconds(actSeconds)}`);
    if (Number.isFinite(breakSeconds)) parts.push(`Break ${utils.formatSeconds(breakSeconds)}`);
    if (Number.isFinite(localCutinSeconds) && localCutinSeconds > 0) parts.push(`Local Cut In ${utils.formatSeconds(localCutinSeconds)}`);
    const note = utils.normalizeText(row.notes || row.description || row.segment_title || row.segment_name || row.timing_note || row.timing_notes);
    if (note) parts.push(note);
    return parts;
  }

  function scheduledTimingLabel(row = {}, fallbackIndex = 0) {
    const direct = Number(utils.firstNonEmpty(row.segment_number, row.slot_number));
    const seq = Number.isFinite(direct) && direct > 0 ? direct : fallbackIndex + 1;
    return `Act ${seq}`;
  }

  function scheduledTimingNote(row = {}) {
    return utils.normalizeText(utils.firstNonEmpty(
      row.notes,
      row.description,
      row.segment_title,
      row.segment_name,
      row.timing_note,
      row.timing_notes
    ));
  }

  function normalizeScheduledTimingRows(timings = []) {
    return [...(Array.isArray(timings) ? timings : [])]
      .map((row, index) => ({
        row,
        sortKey: Number(utils.firstNonEmpty(row.segment_number, row.slot_number, index + 1)) || (index + 1),
        label: scheduledTimingLabel(row, index),
        programSeconds: timingValue(row, ['program_segment_length_seconds', 'segment_seconds', 'act_seconds']),
        breakSeconds: timingValue(row, ['pledge_break_seconds', 'break_length_seconds', 'break_seconds']),
        localCutInSeconds: timingValue(row, ['local_cutin_seconds', 'local_cutin', 'local_cutin_length_seconds']),
        note: scheduledTimingNote(row)
      }))
      .sort((a, b) => a.sortKey - b.sortKey);
  }

  function timingRowsWithCutTimes(timings = []) {
    let cumulativeSeconds = 0;
    return normalizeScheduledTimingRows(timings).map((entry) => {
      const programSeconds = Number.isFinite(entry.programSeconds) ? entry.programSeconds : null;
      const breakSeconds = Number.isFinite(entry.breakSeconds) ? entry.breakSeconds : null;
      const localCutInSeconds = Number.isFinite(entry.localCutInSeconds) ? entry.localCutInSeconds : null;
      const programStartSeconds = cumulativeSeconds;
      const breakCutTimeSeconds = programSeconds != null ? cumulativeSeconds + programSeconds : null;
      const localCutInCutTimeSeconds = breakCutTimeSeconds != null && breakSeconds != null
        ? breakCutTimeSeconds + breakSeconds
        : null;

      // Cut times are positions inside the delivered program/break file.
      // Local cut-ins are station inserts after the break; they should be listed with
      // their start point, but they are not part of the program file and must not
      // push later cut times forward.
      if (localCutInCutTimeSeconds != null) cumulativeSeconds = localCutInCutTimeSeconds;
      else if (breakCutTimeSeconds != null) cumulativeSeconds = breakCutTimeSeconds + (breakSeconds || 0);
      else if (programSeconds != null) cumulativeSeconds += programSeconds;

      return {
        ...entry,
        programStartSeconds,
        breakCutTimeSeconds,
        localCutInCutTimeSeconds,
        cutTimeSeconds: breakCutTimeSeconds
      };
    });
  }

  function scheduledTimingRuntimeSeconds(detail = {}) {
    const rows = normalizeScheduledTimingRows(detail?.timings || []);
    const hasProgramTime = rows.some((entry) => Number.isFinite(entry.programSeconds) && entry.programSeconds > 0);
    const hasBreakTime = rows.some((entry) => Number.isFinite(entry.breakSeconds) && entry.breakSeconds > 0);
    if (!hasProgramTime || !hasBreakTime) return null;
    const totalSeconds = rows.reduce((sum, entry) => {
      const programSeconds = Number.isFinite(entry.programSeconds) ? entry.programSeconds : 0;
      const breakSeconds = Number.isFinite(entry.breakSeconds) ? entry.breakSeconds : 0;
      return sum + programSeconds + breakSeconds;
    }, 0);
    return Number.isFinite(totalSeconds) && totalSeconds > 0 ? totalSeconds : null;
  }

  function scheduledRuntimeInfo(row = {}, cache = null, fallbackMinutes = null) {
    const timingSeconds = cache?.loaded && !cache?.error ? scheduledTimingRuntimeSeconds(cache.detail || {}) : null;
    if (Number.isFinite(timingSeconds) && timingSeconds > 0) {
      return { minutes: Math.round(timingSeconds / 60), label: utils.formatSeconds(timingSeconds), source: 'timing' };
    }
    const runtimeMinutes = Number(derive.runtimeMinutes(row));
    const runtimeClock = derive.actualRuntimeLabel(row);
    if (Number.isFinite(runtimeMinutes) && runtimeMinutes > 0 && runtimeClock !== '—') return { minutes: runtimeMinutes, label: runtimeClock, source: 'program' };
    if (Number.isFinite(runtimeMinutes) && runtimeMinutes > 0) return { minutes: runtimeMinutes, label: `${runtimeMinutes} min`, source: 'program' };
    const fallback = Number(fallbackMinutes);
    if (Number.isFinite(fallback) && fallback > 0) return { minutes: fallback, label: `${fallback} min`, source: 'placement' };
    return { minutes: null, label: 'Length unknown', source: 'unknown' };
  }

  function scheduledPlacementRuntimeMinutes(placement = {}) {
    if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement)) return null;
    const detailKey = scheduleDetailKeyForPlacement(placement);
    const cache = detailKey ? state.scheduleDetailCache?.[detailKey] : null;
    const row = getProgramRowById(placement.programId || '') || {};
    const displayRow = cache?.detail?.program ? utils.mergeRows(cache.detail.program, row) : row;
    const info = scheduledRuntimeInfo(displayRow, cache, placement.lengthMinutes);
    return Number.isFinite(info.minutes) && info.minutes > 0 ? info.minutes : null;
  }

  function premiumLines(value) {
    const text = utils.normalizeText(value);
    if (!text) return ['—'];
    const lines = text
      .replace(/\r/g, '')
      .replace(/\s*;\s*/g, '\n')
      .replace(/\s+(?=\$)/g, '\n')
      .split(/\n+/)
      .map((part) => utils.normalizeText(part))
      .filter(Boolean);
    return lines.length ? lines : [text];
  }

  function premiumLinesHtml(value) {
    return `<div class="scheduled-premium-lines">${premiumLines(value).map((line) => `<div class="scheduled-premium-line">${utils.escapeHtml(line)}</div>`).join('')}</div>`;
  }

  function queueScheduleInlineScrollbarSync() {
    return;
  }

  function syncScheduleInlineScrollbar() {
    return;
  }

  function handleInlineScrollbarDrag(event) {
    return;
  }

  function stopInlineScrollbarDrag() {
    scheduleInlineScrollbar.dragActive = false;
    document.body.classList.remove('schedule-inline-scrollbar-dragging');
  }

  function renderInlineScrollbar() {
    const container = els.scheduleGrid;
    if (!container) return;
    const existing = container.querySelector('.schedule-inline-scrollbar');
    if (existing) existing.remove();
  }

  function scheduleProgramRowForPlacement(placement = {}) {
    if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement)) return null;
    const directId = String(placement.programId || '').trim();
    const directRow = directId ? getProgramRowById(directId) : null;
    if (directRow) return directRow;
    const titleKey = utils.normalizeLookupKey(placement.programTitle || placement.title || '');
    if (!titleKey) return null;
    return getProgramLookupCache().byTitle.get(titleKey) || null;
  }

  function scheduleDetailKeyForPlacement(placement = {}) {
    if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement)) return '';
    const directId = String(placement.programId || '').trim();
    const row = scheduleProgramRowForPlacement(placement);
    return String(scheduleRowLookupId(row) || directId || '').trim();
  }

  function scheduleFundraiserDayKeys(schedule = {}) {
    return schedule?.startDate && schedule?.endDate ? utils.datesBetween(schedule.startDate, schedule.endDate) : [];
  }

  function scheduleOnlineMailCents(schedule = {}) {
    const total = (Number(schedule?.onlineDollars || 0) || 0) + (Number(schedule?.mailDollars || 0) || 0);
    return Math.round(total * 100);
  }

  function scheduleProratedOnlineMailByDate(schedule = {}) {
    const days = scheduleFundraiserDayKeys(schedule);
    const result = new Map();
    if (!days.length) return result;
    const totalCents = scheduleOnlineMailCents(schedule);
    const baseCents = Math.trunc(totalCents / days.length);
    const remainderCents = totalCents - (baseCents * days.length);
    days.forEach((dateKey, index) => {
      result.set(dateKey, baseCents + (index === days.length - 1 ? remainderCents : 0));
    });
    return result;
  }

  function scheduleImportedDates(schedule = {}, importedRows = []) {
    return [...new Set(importedRowsForSchedule(schedule, importedRows)
      .map((row) => importedRowDateKey(row))
      .filter(Boolean))]
      .sort();
  }

  function scheduleDailyMoneyMap(schedule = {}, importedRows = []) {
    const relevantRows = importedRowsForSchedule(schedule, importedRows);
    const broadcastByDate = new Map();
    const importedDates = new Set();
    relevantRows.forEach((row) => {
      const dateKey = importedRowDateKey(row);
      if (!dateKey) return;
      importedDates.add(dateKey);
      broadcastByDate.set(dateKey, (broadcastByDate.get(dateKey) || 0) + (Number(row?.dollars || 0) || 0));
    });
    const manualByDate = scheduleProratedOnlineMailByDate(schedule);
    const result = new Map();
    scheduleFundraiserDayKeys(schedule).forEach((dateKey) => {
      const hasImportedResults = importedDates.has(dateKey);
      const broadcast = hasImportedResults ? (broadcastByDate.get(dateKey) || 0) : 0;
      const onlineMail = hasImportedResults ? ((manualByDate.get(dateKey) || 0) / 100) : 0;
      result.set(dateKey, {
        dateKey,
        hasImportedResults,
        broadcast,
        onlineMail,
        total: broadcast + onlineMail
      });
    });
    return result;
  }

  function scheduleFundraisingMinutesByDate(schedule = {}) {
    const result = new Map(scheduleFundraiserDayKeys(schedule).map((dateKey) => [dateKey, 0]));
    (schedule?.placements || []).forEach((placement) => {
      if (!placement || placement.isNonPledge) return;
      const dateKey = utils.normalizeText(placement.dateKey || '');
      if (!dateKey) return;
      const minutes = Number(placement.lengthMinutes || scheduledPlacementRuntimeMinutes(placement) || 0);
      if (!(minutes > 0)) return;
      result.set(dateKey, (result.get(dateKey) || 0) + minutes);
    });
    return result;
  }

  function scheduleTotalFundraisingMinutes(schedule = {}) {
    return [...scheduleFundraisingMinutesByDate(schedule).values()].reduce((sum, minutes) => sum + Number(minutes || 0), 0);
  }

  function scheduleFundraisingHoursLabel(minutes = 0) {
    const hours = Number(minutes || 0) / 60;
    if (!(hours > 0)) return '0 hr';
    const value = Math.abs(hours - Math.round(hours)) < 0.01 ? Math.round(hours) : Math.round(hours * 10) / 10;
    return `${value} hr`;
  }

  function scheduleStartBucketMoneyMap(schedule = {}, importedRows = []) {
    const result = new Map();
    const add = (minutesValue, dollarsValue) => {
      const minutes = Number(minutesValue);
      if (!Number.isFinite(minutes)) return;
      const normalized = ((minutes % 1440) + 1440) % 1440;
      const bucket = Math.floor(normalized / constants.DEFAULT_SLOT_MINUTES) * constants.DEFAULT_SLOT_MINUTES;
      const current = result.get(bucket) || { dollars: 0, starts: 0 };
      current.dollars += Number(dollarsValue || 0) || 0;
      current.starts += 1;
      result.set(bucket, current);
    };

    importedRowsForSchedule(schedule, importedRows).forEach((row) => {
      if (importedRowIsNonSpecific(row)) return;
      const minutes = importedRowStartMinutes(row);
      if (!Number.isFinite(minutes)) return;
      add(minutes, Number(row?.dollars || 0) || 0);
    });

    (schedule?.placements || []).forEach((placement) => {
      if (!placementHasManualResult(placement)) return;
      add(placement?.startMinutes, placementManualResultDollars(placement));
    });

    return result;
  }

  function schedulePartialOnlineMailTotal(schedule = {}, dayCount = 0) {
    const days = scheduleFundraiserDayKeys(schedule);
    const count = Math.max(0, Math.min(days.length, Math.trunc(Number(dayCount) || 0)));
    if (!days.length || !count) return 0;
    const shares = scheduleProratedOnlineMailByDate(schedule);
    return days.slice(0, count).reduce((sum, dateKey) => sum + ((shares.get(dateKey) || 0) / 100), 0);
  }

  function scheduleFundraiserMonth(schedule = {}) {
    const month = Number(String(schedule?.startDate || '').slice(5, 7));
    return Number.isFinite(month) && month >= 1 && month <= 12 ? month : 0;
  }

  function scheduleFundraiserYear(schedule = {}) {
    const year = Number(String(schedule?.startDate || '').slice(0, 4));
    return Number.isFinite(year) ? year : 0;
  }

  function scheduleFundraiserMonthLabel(schedule = {}) {
    const month = scheduleFundraiserMonth(schedule);
    if (!month) return 'Same fundraiser';
    const date = new Date(2000, month - 1, 1);
    return `${date.toLocaleDateString(undefined, { month: 'long' })} fundraiser`;
  }

  function scheduleComparablePartialResult(schedule = {}, importedRows = [], dayCount = 0) {
    const wantedCount = Math.max(0, Math.trunc(Number(dayCount) || 0));
    if (!wantedCount) return null;
    const relevantRows = importedRowsForSchedule(schedule, importedRows);
    const importedDates = [...new Set(relevantRows.map((row) => importedRowDateKey(row)).filter(Boolean))].sort();
    if (importedDates.length < wantedCount) return null;
    const selectedDates = new Set(importedDates.slice(0, wantedCount));
    const broadcast = relevantRows.reduce((sum, row) => selectedDates.has(importedRowDateKey(row)) ? sum + (Number(row?.dollars || 0) || 0) : sum, 0);
    const onlineMail = schedulePartialOnlineMailTotal(schedule, wantedCount);
    return {
      dayCount: wantedCount,
      broadcast,
      onlineMail,
      total: broadcast + onlineMail
    };
  }

  function scheduleSameFundraiserComparison(schedule = {}, importedRows = []) {
    const currentDays = scheduleImportedDates(schedule, importedRows);
    const dayCount = currentDays.length;
    const currentMonth = scheduleFundraiserMonth(schedule);
    const currentYear = scheduleFundraiserYear(schedule);
    if (!dayCount || !currentMonth || !currentYear) return { dayCount, comparisons: [], previous: null, average: null };

    const bestByYear = new Map();
    (state.schedules || []).forEach((candidate) => {
      if (!candidate || candidate.id === schedule.id || !getScheduleDateSpanInfo(candidate).ok) return;
      const year = scheduleFundraiserYear(candidate);
      if (!year || year >= currentYear || scheduleFundraiserMonth(candidate) !== currentMonth) return;
      const existing = bestByYear.get(year);
      if (!existing || scheduleSameRangePreferenceScore(candidate) > scheduleSameRangePreferenceScore(existing)) bestByYear.set(year, candidate);
    });

    const comparisons = [...bestByYear.entries()]
      .map(([year, candidate]) => {
        const result = scheduleComparablePartialResult(candidate, importedRows, dayCount);
        return result ? { year, schedule: candidate, ...result } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.year - b.year);
    const previous = comparisons[comparisons.length - 1] || null;
    const average = comparisons.length
      ? comparisons.reduce((sum, item) => sum + item.total, 0) / comparisons.length
      : null;
    return { dayCount, comparisons, previous, average };
  }

  function renderSameFundraiserComparison(schedule = {}, importedRows = [], importedRowsReady = false) {
    const el = els.scheduleSameFundraiserComparison;
    if (!el) return;
    if (!schedule) {
      el.innerHTML = '<div class="schedule-comparison-kicker">Same fundraiser comparison</div><div class="schedule-comparison-status">No fundraiser selected.</div>';
      return;
    }
    const fundraiserLabel = scheduleFundraiserMonthLabel(schedule);
    if (!importedRowsReady) {
      el.innerHTML = `<div class="schedule-comparison-kicker">${utils.escapeHtml(fundraiserLabel)}</div><div class="schedule-comparison-status">Loading comparable results…</div>`;
      return;
    }
    const comparison = scheduleSameFundraiserComparison(schedule, importedRows);
    if (!comparison.dayCount) {
      el.innerHTML = `<div class="schedule-comparison-kicker">${utils.escapeHtml(fundraiserLabel)}</div><div class="schedule-comparison-status">Waiting for the first imported result-day.</div>`;
      return;
    }
    const dayLabel = `${comparison.dayCount} imported day${comparison.dayCount === 1 ? '' : 's'}`;
    const previousLabel = comparison.previous ? `Previous ${comparison.previous.year}` : 'Previous';
    const previousValue = comparison.previous ? utils.formatMoney(comparison.previous.total) : 'N/A';
    const averageLabel = comparison.comparisons.length ? `Prior avg (${comparison.comparisons.length})` : 'Prior avg';
    const averageValue = Number.isFinite(comparison.average) ? utils.formatMoney(comparison.average) : 'N/A';
    el.innerHTML = `
      <div class="schedule-comparison-kicker">${utils.escapeHtml(fundraiserLabel)} · first ${utils.escapeHtml(dayLabel)}</div>
      <div class="schedule-comparison-values">
        <span><small>${utils.escapeHtml(previousLabel)}</small><strong>${utils.escapeHtml(previousValue)}</strong></span>
        <span><small>${utils.escapeHtml(averageLabel)}</small><strong>${utils.escapeHtml(averageValue)}</strong></span>
      </div>
    `;
  }

  function schedulePlacementUseKey(placement = {}) {
    if (!placement || isPlaceholderPlacement(placement) || isRegularSchedulePlacement(placement)) return '';
    const directId = String(placement.programId || '').trim();
    if (directId) return `id:${directId}`;
    const titleKey = utils.normalizeLookupKey(placement.programTitle || placement.title || '');
    return titleKey ? `title:${titleKey}` : '';
  }

  function schedulePlacementUseCounts(schedule = {}) {
    const counts = new Map();
    (schedule?.placements || []).forEach((placement) => {
      const key = schedulePlacementUseKey(placement);
      if (!key) return;
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    return counts;
  }

  function renderScheduleGrid() {
    const schedule = getActiveSchedule();
    if (!schedule) {
      els.scheduleEmpty.classList.remove('hidden');
      els.scheduleEditor.classList.add('hidden');
      els.scheduleProgramDetails.innerHTML = '<div class="schedule-hint">Scheduled program details will appear here once you start assigning titles.</div>';
      return;
    }
    const spanInfo = getScheduleDateSpanInfo(schedule);
    if (!spanInfo.ok) {
      els.scheduleEmpty.classList.remove('hidden');
      els.scheduleEditor.classList.add('hidden');
      if (els.scheduleEmpty) {
        const invalidDeleteHtml = canScheduleEdit()
          ? `<div class="schedule-invalid-actions"><button type="button" class="ghost" data-delete-invalid-schedule-id="${utils.escapeHtml(schedule.id)}">Remove this fundraiser</button></div>`
          : '<div class="schedule-hint">Sign in with edit access to remove this fundraiser.</div>';
        els.scheduleEmpty.innerHTML = `<div class="schedule-empty-title">This fundraiser cannot be opened safely.</div><div class="schedule-hint">${utils.escapeHtml(spanInfo.reason)}</div>${invalidDeleteHtml}`;
      }
      els.scheduleProgramDetails.innerHTML = '<div class="schedule-hint">Invalid fundraiser date range. Remove or repair this fundraiser before rendering the calendar.</div>';
      return;
    }

    els.scheduleEmpty.classList.add('hidden');
    els.scheduleEditor.classList.remove('hidden');

    requestScheduleExpectationData();
    if (state.activeWorkspace === 'scheduling') {
      ensureScheduleAdvisorPeers();
      queueScheduleAdvisorPreload(schedule);
    }
    if (!state.scheduleAiringHistoryLoaded && !state.scheduleAiringHistoryLoading) void ensureScheduleAiringHistoryLoaded();
    const dayKeys = visibleDateKeys(schedule);
    const importedRowsReady = Array.isArray(state.scheduleImportedAiringsCache);
    const importedRows = importedRowsReady ? state.scheduleImportedAiringsCache : [];
    if (!importedRowsReady && !state.scheduleImportedAiringsPromise) {
      const scheduleId = schedule.id;
      void ensureScheduleImportedAiringsLoaded().then(() => {
        if (state.activeScheduleId === scheduleId) renderScheduleGrid();
      });
    }
    const dailyMoney = scheduleDailyMoneyMap(schedule, importedRows);
    const dailyFundraisingMinutes = scheduleFundraisingMinutesByDate(schedule);
    const totalFundraisingMinutes = scheduleTotalFundraisingMinutes(schedule);
    const startBucketMoney = scheduleStartBucketMoneyMap(schedule, importedRows);
    renderSameFundraiserComparison(schedule, importedRows, importedRowsReady);
    const windowConfig = getScheduleWindow(state.scheduleView);
    const visibleStartMin = windowConfig.startMinutes;
    const visibleEndMin = windowConfig.endMinutes;
    const times = [];
    for (let minutes = visibleStartMin; minutes < visibleEndMin; minutes += constants.DEFAULT_SLOT_MINUTES) times.push(minutes);
    const placements = annotatePlacements(schedule).flatMap((placement) => toDisplayPlacement(placement, visibleStartMin, visibleEndMin));
    const fundraiserUseCounts = schedulePlacementUseCounts(schedule);
    const fundraisingWindows = normalizedFundraisingWindows(schedule);
    const fundraisingWindowMinutesByDate = new Map();
    fundraisingWindows.forEach((window) => {
      fundraisingWindowMinutesByDate.set(window.dateKey, (fundraisingWindowMinutesByDate.get(window.dateKey) || 0) + Math.max(0, window.endMinutes - window.startMinutes));
    });
    const totalFundraisingWindowMinutes = fundraisingWindows.reduce((sum, window) => sum + Math.max(0, window.endMinutes - window.startMinutes), 0);
    const fundraisingWindowByDisplaySlot = new Map();
    fundraisingWindows.flatMap((window) => toDisplayFundraisingWindow(window, visibleStartMin, visibleEndMin)).forEach((window) => {
      for (let minutes = Number(window.displayStartMinutes); minutes < Number(window.displayEndMinutes); minutes += constants.DEFAULT_SLOT_MINUTES) {
        fundraisingWindowByDisplaySlot.set(`${window.displayDateKey}|${minutes}`, {
          window,
          isStart: minutes === Number(window.displayStartMinutes),
          isEnd: minutes + constants.DEFAULT_SLOT_MINUTES >= Number(window.displayEndMinutes)
        });
      }
    });
    const calendarDetailIds = [...new Set(placements.map((placement) => scheduleDetailKeyForPlacement(placement)).filter(Boolean))];
    if (calendarDetailIds.length) void ensureScheduledDetailsBatch(calendarDetailIds);
    const placementByDisplaySlot = new Map();
    const placementStartByDisplaySlot = new Map();
    placements.forEach((placement) => {
      const startKey = `${placement.displayDateKey}|${placement.displayStartMinutes}`;
      placementStartByDisplaySlot.set(startKey, placement);
      for (let minutes = Number(placement.displayStartMinutes); minutes < Number(placement.displayEndMinutes); minutes += constants.DEFAULT_SLOT_MINUTES) {
        placementByDisplaySlot.set(`${placement.displayDateKey}|${minutes}`, placement);
      }
    });

    const zoom = Math.min(2.8, Math.max(0.12, Number(state.scheduleView.zoom || 1)));
    const editable = canScheduleEdit();
    const columnWidth = Math.max(72, Math.round(126 * Math.min(1.28, 0.54 + (zoom * 0.40))));
    const timeColumnWidth = 96;
    const slotHeight = Math.max(6, Math.round(24 * zoom));
    const timeFontPx = zoom < 0.2 ? 8 : zoom < 0.34 ? 9 : zoom < 0.55 ? 10 : 11;
    const compactTimeLabels = zoom < 0.45;
    const ultraCompactTimeLabels = zoom < 0.22;
    const gridTemplate = `${timeColumnWidth}px repeat(${dayKeys.length}, ${columnWidth}px)`;
    const gridWidth = timeColumnWidth + (dayKeys.length * columnWidth);
    els.scheduleGrid.style.setProperty('--schedule-day-width', `${columnWidth}px`);
    els.scheduleGrid.style.setProperty('--schedule-slot-height', `${slotHeight}px`);
    els.scheduleGrid.style.setProperty('--schedule-time-font-size', `${timeFontPx}px`);
    els.scheduleGrid.style.setProperty('--schedule-time-width', `${timeColumnWidth}px`);
    els.scheduleWindowLabel.textContent = `${visibleStartMin<0?'Prev ':''}${scheduleCalendarClock(visibleStartMin)} – ${visibleEndMin>1440?'Next ':''}${scheduleCalendarClock(visibleEndMin - constants.DEFAULT_SLOT_MINUTES)} · ${scheduleFundraisingHoursLabel(totalFundraisingMinutes)} fundraising scheduled${totalFundraisingWindowMinutes ? ` · ${scheduleFundraisingHoursLabel(totalFundraisingWindowMinutes)} available pledge window${fundraisingWindows.length === 1 ? '' : 's'}` : ''}`;
    if (els.scheduleZoomValue) els.scheduleZoomValue.textContent = `${Math.round(zoom * 100)}%`;

    const header = ['<div class="schedule-corner sticky"></div>'];
    const footer = ['<div class="schedule-corner schedule-foot-corner"></div>'];
    dayKeys.forEach((dateKey) => {
      const label = utils.escapeHtml(formatScheduleDay(dateKey));
      const weekendClass = isWeekendDateKey(dateKey) ? 'weekend' : '';
      const money = dailyMoney.get(dateKey) || { broadcast: 0, onlineMail: 0, total: 0, hasImportedResults: false };
      const historicalRate = money.hasImportedResults ? null : historicalSeasonWeekdayRate(schedule, dateKey);
      const moneyTitle = money.hasImportedResults
        ? `Imported broadcast ${utils.formatMoney(money.broadcast)} + prorated Online/Mail ${utils.formatMoney(money.onlineMail)}`
        : historicalRate
          ? `${historicalRate.season} ${historicalRate.weekday} historical average from ${historicalRate.daySamples} completed day${historicalRate.daySamples === 1 ? '' : 's'} across ${historicalRate.fundraiserSamples} fundraiser${historicalRate.fundraiserSamples === 1 ? '' : 's'}`
          : 'No imported results for this date yet; no matching historical season/day rate is available.';
      const dayMoneyHtml = money.hasImportedResults
        ? `<span class="schedule-day-total reported" title="${utils.escapeHtml(moneyTitle)}">${utils.escapeHtml(utils.formatMoney(money.total))}</span>`
        : historicalRate
          ? `<span class="schedule-day-historical-rate" title="${utils.escapeHtml(moneyTitle)}"><small>Historic ${utils.escapeHtml(historicalRate.season)} ${utils.escapeHtml(historicalRate.weekday)}</small><strong>${utils.escapeHtml(utils.formatMoney(historicalRate.averageRate))}/broadcast hr</strong><em>${historicalRate.daySamples} day${historicalRate.daySamples === 1 ? '' : 's'} · ${historicalRate.fundraiserSamples} drive${historicalRate.fundraiserSamples === 1 ? '' : 's'}</em></span>`
          : '<span class="schedule-day-total unreported" title="No imported results or matching historical season/day rate">Actual TBD</span>';
      const fundraisingHours = scheduleFundraisingHoursLabel(dailyFundraisingMinutes.get(dateKey) || 0);
      const fundraisingWindowMinutes = fundraisingWindowMinutesByDate.get(dateKey) || 0;
      const fundraisingWindowHours = scheduleFundraisingHoursLabel(fundraisingWindowMinutes);
      header.push(`<div class="schedule-day-head sticky ${weekendClass}"><span class="schedule-day-date">${label}</span>${dayMoneyHtml}<span class="schedule-day-hours" style="font-size:.68rem;color:#5f7383;font-weight:800;">${utils.escapeHtml(fundraisingHours)} fundraising${fundraisingWindowMinutes ? ` · ${utils.escapeHtml(fundraisingWindowHours)} window` : ''}</span></div>`);
      footer.push(`<div class="schedule-day-head schedule-day-foot ${weekendClass}"><span>${label}</span></div>`);
    });

    const guideMinutes = new Set([0,420,1200,1440]);
    const body = [];
    times.forEach((minutes) => {
      const normalizedMinutes = ((minutes % 1440) + 1440) % 1440;
      const overlapRow=minutes<0 || minutes>=1440;
      const rowMoney = overlapRow ? null : startBucketMoney.get(normalizedMinutes) || null;
      const hasRowMoney = Boolean(rowMoney && Number(rowMoney.starts || 0) > 0);
      const isHighlightedRow = Number(state.scheduleHighlightedRowMinutes) === minutes;
      const showTimeLabel = isHighlightedRow || hasRowMoney || !compactTimeLabels || (ultraCompactTimeLabels ? (normalizedMinutes % 120 === 0) : (normalizedMinutes % 60 === 0));
      const guideClass = guideMinutes.has(minutes) || guideMinutes.has(normalizedMinutes) ? ' guide-line-red' : '';
      const rowHighlightClass = isHighlightedRow ? ' row-highlighted' : '';
      const timeLabel = scheduleCalendarClock(minutes);
      const timeLabelHelp = isHighlightedRow ? `Clear ${timeLabel} row highlight` : `Highlight ${timeLabel} row across the calendar`;
      const rowMoneyTitle = hasRowMoney
        ? `${utils.formatCount(rowMoney.starts)} program${Number(rowMoney.starts) === 1 ? '' : 's'} started in this 30-minute bucket; broadcast proceeds ${utils.formatMoney(rowMoney.dollars)}`
        : '';
      const rowMoneyHtml = hasRowMoney
        ? `<span class="schedule-time-row-total" title="${utils.escapeHtml(rowMoneyTitle)}">${utils.escapeHtml(utils.formatMoney(rowMoney.dollars))}</span>`
        : '';
      body.push(`<button type="button" class="schedule-time-label ${showTimeLabel ? '' : 'quiet'}${overlapRow ? ' schedule-overlap-row' : ''}${guideClass}${rowHighlightClass}" data-schedule-row-minutes="${minutes}" aria-pressed="${isHighlightedRow ? 'true' : 'false'}" aria-label="${utils.escapeHtml(timeLabelHelp)}" title="${utils.escapeHtml(timeLabelHelp)}"><span><span class="schedule-time-clock">${showTimeLabel ? utils.escapeHtml(timeLabel) : ''}</span>${minutes===-60?'<small class="schedule-overlap-label">Previous day</small>':minutes===1440?'<small class="schedule-overlap-label">Next day</small>':''}${rowMoneyHtml}</span></button>`);
      dayKeys.forEach((displayDateKey) => {
        const {dateKey:actualDateKey,minutes:actualMinutes,key:slotKey}=scheduleCalendarSlot(displayDateKey,minutes);
        const displaySlotKey = `${displayDateKey}|${minutes}`;
        const placement = placementByDisplaySlot.get(displaySlotKey) || null;
        const isStart = placementStartByDisplaySlot.has(displaySlotKey);
        const fundraisingWindowMark = fundraisingWindowByDisplaySlot.get(displaySlotKey) || null;
        const fundraisingWindowClass = fundraisingWindowMark
          ? ` fundraising-window-slot fundraising-window-${utils.escapeHtml(fundraisingWindowMark.window.priority)}${fundraisingWindowMark.isStart ? ' fundraising-window-start' : ''}${fundraisingWindowMark.isEnd ? ' fundraising-window-end' : ''}`
          : '';
        const fundraisingWindowTitle = fundraisingWindowMark
          ? `${fundraisingWindowPriorityLabel(fundraisingWindowMark.window.priority)} · ${fundraisingWindowMark.window.endMinutes - fundraisingWindowMark.window.startMinutes} min fundraising window${fundraisingWindowMark.window.note ? ` · ${fundraisingWindowMark.window.note}` : ''}`
          : '';
        const style = isStart ? `height:${placementHeight(placement.displayLengthMinutes, slotHeight)};` : '';
        const hasImportedData = isStart && placementHasImportedAiring(placement, placement.dateKey, placement.startMinutes);
        const hasManualData = isStart && !hasImportedData && placementHasManualResult(placement);
        const isPlaceholder = isPlaceholderPlacement(placement);
        const isRegular = isRegularSchedulePlacement(placement);
        const breakMode = (isStart && !isPlaceholder && !placement?.isNonPledge)
          ? calendarPlacementBreakMode(schedule, placement)
          : '';
        const breakModeClass = breakMode ? `break-mode-${breakMode.replace(/_/g, '-')}` : '';
        const klass = [
          placement ? (placement.isFirstRun ? 'first-run' : 'repeat-run') : '',
          placement?.isNonPledge ? 'non-pledge' : '',
          isPlaceholder ? 'placeholder' : '',
          isRegular ? 'regular-schedule' : '',
          breakModeClass,
          hasImportedData ? 'imported-data' : (hasManualData ? 'manual-data' : '')
        ].filter(Boolean).join(' ');
        const expectationBadge = isStart && !isPlaceholder ? scheduleExpectationBadgeHtml(placement, placement.dateKey, placement.startMinutes) : '';
        const manualResultBadge = hasManualData ? `<span class="schedule-placement-manual-result" title="Manual pledge result">${utils.escapeHtml(utils.formatMoney(placementManualResultDollars(placement)))}</span>` : '';
        const scheduleNote = placementScheduleNote(placement);
        const placementNoteHtml = isStart && scheduleNote && (isPlaceholder || isRegular)
          ? `<span class="schedule-placement-note">${utils.escapeHtml(scheduleNote)}</span>`
          : '';
        const subtitleBits = [];
        if (placement) {
          subtitleBits.push(`${utils.escapeHtml(String(placement.lengthMinutes))} min`);
          if (isPlaceholder) subtitleBits.push('placeholder');
          if (isRegular) subtitleBits.push('REGULAR · NO PLEDGE');
          else if (placement.isNonPledge) subtitleBits.push('non-pledge');
          if (breakMode) subtitleBits.push(utils.escapeHtml(breakModeLabel(breakMode)));
        }
        const workflowChecks = isStart && editable && placement && !placement.isNonPledge && !isPlaceholder
          ? `<span class="schedule-placement-status-toggles" data-placement-transfer-toggle>
              <label class="schedule-placement-status-toggle"><input type="checkbox" data-grid-break-info-placement-id="${utils.escapeHtml(placement.id)}" ${placement.breakInfoComplete ? 'checked' : ''}><span class="schedule-placement-status-check"></span><span class="schedule-placement-status-label">Break info</span></label>
              <label class="schedule-placement-status-toggle"><input type="checkbox" data-grid-transfer-placement-id="${utils.escapeHtml(placement.id)}" ${placement.transferredToStation ? 'checked' : ''}><span class="schedule-placement-status-check"></span><span class="schedule-placement-status-label">Schd</span></label>
            </span>`
          : '';
        const breakModeBadge = isStart && breakMode
          ? `<span class="schedule-break-mode-calendar-badge ${utils.escapeHtml(breakModeClass)}" title="${utils.escapeHtml(breakModeLabel(breakMode))}">${breakMode === BREAK_MODES.LIVE ? 'LIVE' : (breakMode === BREAK_MODES.WEB_ONLY ? 'WEB' : 'PHONES')}</span>`
          : '';
        const useKey = isStart ? schedulePlacementUseKey(placement) : '';
        const fundraiserUseCount = useKey ? Number(fundraiserUseCounts.get(useKey) || 0) : 0;
        const fundraiserUseHtml = isStart && !isPlaceholder && !isRegular && fundraiserUseCount
          ? ` <span class="schedule-placement-use-count" title="Scheduled ${fundraiserUseCount} time${fundraiserUseCount === 1 ? '' : 's'} in this fundraiser">(${fundraiserUseCount})</span>`
          : '';
        const placementTitleHtml = !isStart || !placement
          ? ''
          : isPlaceholder
            ? `<strong>${utils.escapeHtml(placeholderTitle(placement))}</strong>`
            : isRegular
              ? `<strong>${utils.escapeHtml(placement.programTitle || 'Regular program')}</strong>`
              : `${renderProgramTitleLink(placement.isNonPledge ? '' : placement.programId, placement.programTitle, { nested: true, className: 'schedule-placement-title-link', titleAttr: placement.programTitle })}${fundraiserUseHtml}`;
        body.push(`
          <button type="button" class="schedule-slot ${isWeekendDateKey(actualDateKey) ? 'weekend' : ''}${overlapRow?' schedule-overlap-row':''}${guideClass}${rowHighlightClass}${fundraisingWindowClass} ${state.selectedScheduleSlot?.key === slotKey ? 'selected' : ''} ${editable ? '' : 'viewer-only'}" data-slot-key="${utils.escapeHtml(slotKey)}" data-date-key="${utils.escapeHtml(actualDateKey)}" data-display-date-key="${utils.escapeHtml(displayDateKey)}" data-minutes="${actualMinutes}" data-display-minutes="${minutes}"${fundraisingWindowTitle ? ` title="${utils.escapeHtml(fundraisingWindowTitle)}"` : ''}>
            ${fundraisingWindowMark?.isStart ? `<span class="schedule-fundraising-window-tag"><strong>${utils.escapeHtml(fundraisingWindowPriorityLabel(fundraisingWindowMark.window.priority))}</strong>${fundraisingWindowMark.window.note ? `<span class="schedule-fundraising-window-note">${utils.escapeHtml(fundraisingWindowMark.window.note)}</span>` : ''}</span>` : ''}
            ${isStart ? `<span title="${utils.escapeHtml(placement.programTitle)}" draggable="${editable ? 'true' : 'false'}" class="schedule-placement ${klass} ${placement.overlapCopy?'schedule-placement-overlap-copy':''} ${editable ? '' : 'locked'}" data-placement-id="${utils.escapeHtml(placement.id)}" data-date-key="${utils.escapeHtml(placement.dateKey)}" data-minutes="${placement.startMinutes}" data-live-break="${breakMode === BREAK_MODES.LIVE ? 'true' : 'false'}" data-break-mode="${utils.escapeHtml(breakMode)}" style="${style}">${workflowChecks}${breakModeBadge}${placementTitleHtml}<span>${placement.continuesFromPrevious?'Continued · ':''}${subtitleBits.join(' · ')}${placement.continuesBeyondView?' · Continues…':''}</span>${placementNoteHtml}${manualResultBadge}${expectationBadge}</span>` : ''}
          </button>
        `);
      });
    });

    const guideOverlays = [0,420,1200,1440]
      .filter((minutes) => minutes >= visibleStartMin && minutes < visibleEndMin)
      .map((minutes) => `<div class="schedule-guide-overlay" style="top:${((minutes - visibleStartMin) / constants.DEFAULT_SLOT_MINUTES) * slotHeight}px"></div>`)
      .join('');
    const highlightedMinutes = Number(state.scheduleHighlightedRowMinutes);
    const rowHighlightOverlay = Number.isFinite(highlightedMinutes) && highlightedMinutes >= visibleStartMin && highlightedMinutes < visibleEndMin
      ? `<div class="schedule-row-highlight-overlay" aria-hidden="true" style="top:${((highlightedMinutes - visibleStartMin) / constants.DEFAULT_SLOT_MINUTES) * slotHeight}px; left:${timeColumnWidth}px; width:${dayKeys.length * columnWidth}px; height:${slotHeight}px;"></div>`
      : '';

    const sameGridSchedule = els.scheduleGrid.dataset.renderedScheduleId === String(schedule.id);
    const priorGridScroll = sameGridSchedule ? {top:els.scheduleGrid.scrollTop,left:els.scheduleGrid.scrollLeft} : null;
    els.scheduleGrid.dataset.renderedScheduleId = String(schedule.id);
    els.scheduleGrid.innerHTML = `
      <div class="schedule-grid-head" style="grid-template-columns:${gridTemplate}; width:${gridWidth}px; min-width:${gridWidth}px;">${header.join('')}</div>
      <div class="schedule-grid-body" style="grid-template-columns:${gridTemplate}; width:${gridWidth}px; min-width:${gridWidth}px;">${body.join('')}${guideOverlays}${rowHighlightOverlay}</div>
      <div class="schedule-grid-foot" style="grid-template-columns:${gridTemplate}; width:${gridWidth}px; min-width:${gridWidth}px;">${footer.join('')}</div>
    `;
    if (priorGridScroll) { els.scheduleGrid.scrollTop=priorGridScroll.top; els.scheduleGrid.scrollLeft=priorGridScroll.left; }
    const slotFitCacheDirty = (schedule.placements || []).some((item) => item?.__slotFitCacheDirty);
    if (slotFitCacheDirty) {
      (schedule.placements || []).forEach((item) => { delete item.__slotFitCacheDirty; });
      void persistSchedules(schedule);
    }
    renderInlineScrollbar();
    renderScheduledProgramDetails();
  }


  function scheduleDetailHasBreakInfo(detail = {}) {
    const rows = normalizeScheduledTimingRows(detail?.timings || []);
    return rows.some((entry) => (Number.isFinite(entry.breakSeconds) && entry.breakSeconds > 0)
      || (Number.isFinite(entry.localCutInSeconds) && entry.localCutInSeconds > 0));
  }

  function signedMoney(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return '—';
    const prefix = numeric > 0 ? '+' : (numeric < 0 ? '-' : '');
    return `${prefix}${utils.formatMoney(Math.abs(numeric))}`;
  }

  function slotFitResultForOccurrence(placement = {}) {
    try {
      const direct = App.performanceUi?.getScheduleExpectationForPlacement?.(placement, placement.dateKey, placement.startMinutes);
      if (direct) return direct;
    } catch (error) {
      console.warn('Schedule detail Slot Fit projection failed.', error);
    }
    return placement?.slotFitCache?.result || null;
  }

  function slotFitOccurrenceHtml(placement = {}) {
    const result = slotFitResultForOccurrence(placement);
    const projected = Number(result?.projectedAvg);
    const actualRaw = Number(placement?.importedBroadcastDollars);
    const actualKnown = Number.isFinite(actualRaw) && (actualRaw > 0 || placement?.importedFromReport || placement?.sourceAiringHash);
    if (!Number.isFinite(projected) && !actualKnown) return '';
    const actualText = actualKnown ? utils.formatMoney(actualRaw) : 'Actual TBD';
    const projectedText = Number.isFinite(projected) ? utils.formatMoney(projected) : 'Projection TBD';
    const deltaText = Number.isFinite(projected) && actualKnown ? ` · Δ ${signedMoney(actualRaw - projected)}` : '';
    const tone = Number.isFinite(projected) && actualKnown
      ? (actualRaw >= projected ? 'good' : 'weak')
      : 'pending';
    return `<div class="scheduled-slot-fit-tracker ${tone}"><span class="mini-label inline">Slot Fit</span><span>Projected ${utils.escapeHtml(projectedText)} · Actual ${utils.escapeHtml(actualText)}${utils.escapeHtml(deltaText)}</span></div>`;
  }

  function invalidateScheduleDetail(programId = '') {
    state.scheduleDetailCache = {};
    state.scheduleDetailBatchPending = {};
    if (state.activeWorkspace === 'scheduling') renderScheduledProgramDetails();
  }

  function timingSummaryHtml(cacheEntry) {
    const timings = cacheEntry?.timings || [];
    const rows = timingRowsWithCutTimes(timings);
    if (!rows.length) return '<div class="scheduled-program-note">TBD</div>';
    return `
      <div class="segment-table-wrap scheduled-break-detail-table-wrap">
        <table class="segment-table timing-acts-table scheduled-break-detail-table">
          <thead>
            <tr>
              <th>Act</th>
              <th>Program</th>
              <th>Break <span class="export-muted">(cut time)</span></th>
              <th>Local Cut In</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((entry) => `
              <tr>
                <td>${utils.escapeHtml(entry.label)}</td>
                <td>${utils.escapeHtml(Number.isFinite(entry.programSeconds) ? utils.formatSeconds(entry.programSeconds) : '—')}</td>
                <td>${Number.isFinite(entry.breakSeconds) ? `${utils.escapeHtml(utils.formatSeconds(entry.breakSeconds))}${Number.isFinite(entry.breakCutTimeSeconds) ? ` <span class="export-cut-time">(${utils.escapeHtml(utils.formatSeconds(entry.breakCutTimeSeconds))})</span>` : ''}` : 'TBD'}</td>
                <td>${Number.isFinite(entry.localCutInSeconds) ? `${utils.escapeHtml(utils.formatSeconds(entry.localCutInSeconds))}${Number.isFinite(entry.localCutInCutTimeSeconds) ? ` <span class="export-cut-time">(${utils.escapeHtml(utils.formatSeconds(entry.localCutInCutTimeSeconds))})</span>` : ''}` : 'TBD'}</td>
                <td>${utils.escapeHtml(entry.note || '—')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function scheduleScheduledProgramDetailsRerender() {
    window.clearTimeout(scheduledDetailRerenderTimer);
    scheduledDetailRerenderTimer = window.setTimeout(() => {
      scheduledDetailRerenderTimer = 0;
      renderScheduledProgramDetails();
    }, 60);
  }

  async function ensureScheduledDetailsBatch(programIds = []) {
    const wantedIds = [...new Set((Array.isArray(programIds) ? programIds : [programIds])
      .map((value) => `${value || ''}`.trim())
      .filter(Boolean))];
    const neededIds = wantedIds.filter((programId) => !state.scheduleDetailCache[programId]?.loaded && !state.scheduleDetailCache[programId]?.loading);
    if (!neededIds.length || !state.client) return;
    if (!state.scheduleDetailBatchPending) state.scheduleDetailBatchPending = {};
    const batchKey = neededIds.slice().sort().join('|');
    if (state.scheduleDetailBatchPending[batchKey]) return state.scheduleDetailBatchPending[batchKey];
    neededIds.forEach((programId) => {
      state.scheduleDetailCache[programId] = {
        ...(state.scheduleDetailCache[programId] || {}),
        loading: true,
        loaded: false
      };
    });
    const task = (async () => {
      try {
        const detailMap = await App.data.fetchProgramDetailsBatch(neededIds);
        neededIds.forEach((programId) => {
          const detail = detailMap?.[programId] || { program: null, timings: [], driveResults: [], airings: [], warnings: [] };
          state.scheduleDetailCache[programId] = { loading: false, loaded: true, detail };
        });
      } catch (error) {
        neededIds.forEach((programId) => {
          state.scheduleDetailCache[programId] = { loading: false, loaded: true, error };
        });
      } finally {
        delete state.scheduleDetailBatchPending[batchKey];
        if (state.activeWorkspace === 'scheduling' && getActiveSchedule()) renderScheduleGrid();
        else scheduleScheduledProgramDetailsRerender();
      }
    })();
    state.scheduleDetailBatchPending[batchKey] = task;
    return task;
  }

  function renderScheduledProgramDetails() {
    const schedule = getActiveSchedule();
    const scheduleKey = schedule ? scheduleUndoKey(schedule) : '';
    const detailsHost = els.scheduleProgramDetails;
    const expandedProgramIds = new Set(detailsHost.dataset.scheduleDetailScope === scheduleKey
      ? [...detailsHost.querySelectorAll('details[data-scheduled-detail-card][open]')].map((card) => card.dataset.scheduledDetailCard)
      : []);
    detailsHost.dataset.scheduleDetailScope = scheduleKey;
    if (schedule) void ensureScheduleBroadcastTotal(schedule);
    const fundraiserSummaryHtml = (() => {
      if (!schedule) return '';
      const broadcast = scheduleBroadcastTotal(schedule);
      const imported = scheduleImportedAiringTotal(schedule);
      const importedProgramSpecific = scheduleImportedProgramSpecificTotal(schedule);
      const importedNonSpecific = scheduleImportedNonSpecificTotal(schedule);
      const diff = Math.round(((broadcast || 0) - (imported || 0)) * 100) / 100;
      const mismatch = broadcast > 0 && imported > 0 && Math.abs(diff) >= 0.01;
      const extra = `${imported > 0 ? `<div class="scheduled-data-chunk"><span class="mini-label inline">Imported total</span><span>${utils.escapeHtml(utils.formatMoney(imported))}</span></div>` : ''}${importedProgramSpecific > 0 ? `<div class="scheduled-data-chunk"><span class="mini-label inline">Program-specific</span><span>${utils.escapeHtml(utils.formatMoney(importedProgramSpecific))}</span></div>` : ''}${importedNonSpecific > 0 ? `<div class="scheduled-data-chunk"><span class="mini-label inline">Non-specific</span><span>${utils.escapeHtml(utils.formatMoney(importedNonSpecific))}</span></div>` : ''}${mismatch ? `<div class="scheduled-data-chunk"><span class="mini-label inline">Difference</span><span>${utils.escapeHtml(utils.formatMoney(diff))}</span></div>` : ''}`;
      return extra ? `<div class="schedule-fundraiser-summary schedule-fundraiser-summary-compact">${extra}</div>` : '';
    })();
    if (!schedule || !schedule.placements?.length) {
      els.scheduleProgramDetails.innerHTML = fundraiserSummaryHtml || '<div class="schedule-hint">Scheduled program details will appear here once you start assigning titles.</div>';
      return;
    }
    const pledgePlacements = annotatePlacements(schedule).filter((placement) => !placement.isNonPledge && !isPlaceholderPlacement(placement));
    if (!pledgePlacements.length) {
      els.scheduleProgramDetails.innerHTML = `${fundraiserSummaryHtml}<div class="schedule-hint">Only placeholders or non-pledge markers are on this calendar right now. They stay on the calendar, but they do not appear in the pledge detail list below until swapped for real pledge titles.</div>`;
      return;
    }
    const grouped = new Map();
    pledgePlacements.forEach((placement) => {
      const key = String(placement.programId || placement.programTitle || placement.id);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(placement);
    });
    const groupedEntries = [...grouped.entries()];
    const detailKeyByGroup = new Map(groupedEntries.map(([groupKey, occurrences]) => [
      groupKey,
      scheduleDetailKeyForPlacement(occurrences?.[0] || {})
    ]));
    void ensureScheduledDetailsBatch([...new Set(groupedEntries.map(([groupKey]) => detailKeyByGroup.get(groupKey)).filter(Boolean))]);
    const loadingCount = groupedEntries.filter(([groupKey]) => {
      const detailKey = detailKeyByGroup.get(groupKey);
      return detailKey && state.scheduleDetailCache[detailKey]?.loading && !state.scheduleDetailCache[detailKey]?.loaded;
    }).length;
    const loadedCount = groupedEntries.filter(([groupKey]) => {
      const detailKey = detailKeyByGroup.get(groupKey);
      return detailKey && state.scheduleDetailCache[detailKey]?.loaded;
    }).length;
    const progressHtml = loadingCount
      ? `<div class="schedule-detail-progress">Loading detailed break/history data for ${utils.escapeHtml(utils.formatCount(loadingCount))} of ${utils.escapeHtml(utils.formatCount(groupedEntries.length))} titles… ${utils.escapeHtml(utils.formatCount(loadedCount))} ready.</div>`
      : '';

    els.scheduleProgramDetails.innerHTML = fundraiserSummaryHtml + progressHtml + groupedEntries.map(([programId, occurrences]) => {
      const row = scheduleProgramRowForPlacement(occurrences?.[0] || {}) || getProgramRowById(programId) || {};
      const cache = state.scheduleDetailCache[detailKeyByGroup.get(programId) || ''];
      const detail = cache?.detail || null;
      const displayRow = detail?.program ? utils.mergeRows(detail.program, row) : row;
      const runtimeInfo = scheduledRuntimeInfo(displayRow, cache, occurrences[0]?.lengthMinutes);
      const runtimeLabel = runtimeInfo.label;
      const metaBits = [runtimeLabel, derive.nola(displayRow) || 'No NOLA', derive.topicPrimary(displayRow) || 'No topic'];
      const avgPerFundraiser = Number(derive.avgPerFundraiser(displayRow) || 0) || 0;
      const fundraiserCount = historicalFundraiserCount(displayRow, detail);
      const rawTotalRaised = Number(derive.totalRaised(displayRow) || 0) || 0;
      const computedHistoricalTotal = rawTotalRaised > 0
        ? rawTotalRaised
        : (avgPerFundraiser > 0 ? (fundraiserCount > 0 ? (avgPerFundraiser * fundraiserCount) : avgPerFundraiser) : 0);
      const historicalTotalDisplay = computedHistoricalTotal > 0 ? utils.formatMoney(computedHistoricalTotal) : 'N/A';
      const historicalAvgDisplay = avgPerFundraiser > 0
        ? `${utils.formatMoney(avgPerFundraiser)} (${utils.formatCount(Math.max(fundraiserCount, 0))})`
        : 'N/A';
      const historicalAiringLines = historicalAiringHistoryLines(detail);
      const historicalAiringHtml = historicalAiringLines.length
        ? `<div class="scheduled-premium-lines scheduled-history-lines">${historicalAiringLines.map((line) => `<div class="scheduled-premium-line scheduled-history-line">${utils.escapeHtml(line)}</div>`).join('')}</div>`
        : `<div class="scheduled-program-note">${cache?.loaded ? 'TBD' : 'Loading…'}</div>`;
      const scheduledRows = occurrences
        .sort((a, b) => (`${a.dateKey}|${a.startMinutes}`).localeCompare(`${b.dateKey}|${b.startMinutes}`))
        .map((item) => {
          const slotFitHtml = slotFitOccurrenceHtml(item);
          return `
          <div class="scheduled-occurrence-row">
            <span class="scheduled-occurrence-slot">${utils.escapeHtml(slotLabel(item.dateKey, item.startMinutes))}${canonicalScheduleBreakMode(item) ? ` · ${utils.escapeHtml(breakModeLabel(canonicalScheduleBreakMode(item)))}` : ''}</span>
            <span class="scheduled-occurrence-statuses">
              <label class="schedule-placement-status-toggle schedule-detail-status-toggle"><input type="checkbox" data-break-info-placement-id="${utils.escapeHtml(item.id)}" ${item.breakInfoComplete ? 'checked' : ''}><span class="schedule-placement-status-check"></span><span>Break info</span></label>
              <label class="schedule-placement-status-toggle schedule-detail-status-toggle"><input type="checkbox" data-transfer-placement-id="${utils.escapeHtml(item.id)}" ${item.transferredToStation ? 'checked' : ''}><span class="schedule-placement-status-check"></span><span>Schd</span></label>
            </span>
            ${slotFitHtml}
          </div>
        `;
        }).join('');
      let breakHtml = '<div class="scheduled-program-note">Loading…</div>';
      if (cache?.error) breakHtml = `<div class="scheduled-program-note">Break detail unavailable: ${utils.escapeHtml(cache.error.message || 'load failed')}</div>`;
      else if (cache?.loaded) breakHtml = timingSummaryHtml(cache.detail);
      return `
        <details class="scheduled-program-card compact-program-card scheduled-program-card-collapsed" data-scheduled-detail-card="${utils.escapeHtml(programId)}"${expandedProgramIds.has(programId) ? ' open' : ''}>
          <summary class="scheduled-program-summary-row">
            <span class="scheduled-program-title-wrap">
              <strong class="scheduled-program-accordion-title">${utils.escapeHtml(derive.title(displayRow) || occurrences[0].programTitle || 'Untitled program')}</strong>
              <span class="scheduled-program-meta-inline">${metaBits.map((bit) => `<span>${utils.escapeHtml(bit)}</span>`).join('<span class="meta-dot">•</span>')}</span>
            </span>
            ${renderProgramTitleLink(programId, derive.title(displayRow) || occurrences[0].programTitle, { className: 'schedule-card-title-link scheduled-program-library-link', html: '<span>Library</span>', titleAttr: 'Open program in library' })}
          </summary>
          <div class="scheduled-program-line scheduled-program-line-bottom scheduled-program-expanded-detail">
            <div class="scheduled-data-chunk"><span class="mini-label inline">Distributor</span><span>${utils.escapeHtml(derive.distributor(displayRow) || '—')}</span></div>
            <div class="scheduled-data-chunk"><span class="mini-label inline">Historical Total Raised</span><span>${utils.escapeHtml(historicalTotalDisplay)}</span></div>
            <div class="scheduled-data-chunk"><span class="mini-label inline">Historical Avg / Fundraiser</span><span>${utils.escapeHtml(historicalAvgDisplay)}</span>${historicalAiringHtml}</div>
            <div class="scheduled-data-chunk scheduled-premium-chunk"><span class="mini-label inline">Premiums</span>${premiumLinesHtml(derive.premiumSummary(displayRow) || '—')}</div>
            <div class="scheduled-data-chunk scheduled-occurrence-chunk"><span class="mini-label inline">Breaks in ProTrack</span><div class="scheduled-occurrence-list">${scheduledRows}</div></div>
            <div class="scheduled-data-chunk scheduled-break-detail-chunk"><span class="mini-label inline">Break Detail</span>${breakHtml}</div>
          </div>
        </details>
      `;
    }).join('');
  }

  function placeholderLengthOptionsHtml(selectedMinutes = 60) {
    const selected = placeholderLengthMinutes(selectedMinutes);
    const options = [15, 30, 60, 90, 120, 150, 180, 210, 240, 300, 360];
    if (!options.includes(selected)) options.push(selected);
    options.sort((a, b) => a - b);
    return options.map((minutes) => `<option value="${minutes}"${minutes === selected ? ' selected' : ''}>${minutes} min</option>`).join('');
  }

  function renderPlaceholderControls(currentPlacement = null, editable = false) {
    const existingPlaceholder = isPlaceholderPlacement(currentPlacement);
    const titleValue = existingPlaceholder ? placeholderTitle(currentPlacement) : utils.normalizeText(state.scheduleProgramQuery || '');
    const lengthValue = existingPlaceholder ? placeholderLengthMinutes(currentPlacement.lengthMinutes) : 60;
    const noteValue = existingPlaceholder ? placementScheduleNote(currentPlacement) : '';
    const buttonText = existingPlaceholder ? 'Update placeholder' : 'Add placeholder';
    const findText = existingPlaceholder ? 'Find matching programs' : 'Search this title';
    return `
      <section class="schedule-placeholder-panel" aria-label="Placeholder block">
        <div class="schedule-placeholder-head">
          <strong>Placeholder block</strong>
          <span>Use this when you know the title idea but have not picked the real library record yet.</span>
        </div>
        <div class="schedule-placeholder-grid">
          <label class="filter-field search-grow">
            <span class="filter-label">Placeholder title</span>
            <input id="schedule-placeholder-title" type="text" value="${utils.escapeHtml(titleValue)}" placeholder="Type a temporary program title" ${editable ? '' : 'disabled'}>
          </label>
          <label class="filter-field">
            <span class="filter-label">Length</span>
            <select id="schedule-placeholder-length" ${editable ? '' : 'disabled'}>${placeholderLengthOptionsHtml(lengthValue)}</select>
          </label>
          <label class="filter-field schedule-note-field">
            <span class="filter-label">Note <span class="muted">(optional)</span></span>
            <input id="schedule-placeholder-note" type="text" value="${utils.escapeHtml(noteValue)}" placeholder="Why is this placeholder here?" ${editable ? '' : 'disabled'}>
          </label>
          <div class="schedule-placeholder-actions">
            <button type="button" class="secondary" id="schedule-placeholder-save-button" ${editable ? '' : 'disabled'}>${buttonText}</button>
            <button type="button" class="ghost" id="schedule-placeholder-find-button" ${editable ? '' : 'disabled'}>${findText}</button>
          </div>
        </div>
      </section>
    `;
  }

  function renderRegularScheduleControls(currentPlacement = null, editable = false) {
    const existingRegular = isRegularSchedulePlacement(currentPlacement);
    const titleValue = existingRegular ? utils.normalizeText(currentPlacement?.programTitle || '') : '';
    const lengthValue = existingRegular ? placeholderLengthMinutes(currentPlacement?.lengthMinutes) : 60;
    const noteValue = existingRegular ? placementScheduleNote(currentPlacement) : '';
    const buttonText = existingRegular ? 'Update regular program' : 'Add regular program';
    return `
      <section class="schedule-regular-panel" aria-label="Regular schedule not for pledge">
        <div class="schedule-regular-head">
          <strong>Regular schedule · Not for pledge</strong>
          <span>Use this for a normal program that overlaps the fundraiser but will not carry fundraising breaks. It occupies calendar time and is excluded from pledge hours and financial tracking.</span>
        </div>
        <div class="schedule-regular-grid">
          <label class="filter-field search-grow">
            <span class="filter-label">Program title</span>
            <input id="schedule-regular-title" type="text" value="${utils.escapeHtml(titleValue)}" placeholder="Type the regular-schedule title" ${editable ? '' : 'disabled'}>
          </label>
          <label class="filter-field">
            <span class="filter-label">Length</span>
            <select id="schedule-regular-length" ${editable ? '' : 'disabled'}>${placeholderLengthOptionsHtml(lengthValue)}</select>
          </label>
          <label class="filter-field schedule-note-field">
            <span class="filter-label">Note <span class="muted">(optional)</span></span>
            <input id="schedule-regular-note" type="text" value="${utils.escapeHtml(noteValue)}" placeholder="Optional scheduling note" ${editable ? '' : 'disabled'}>
          </label>
          <div class="schedule-regular-actions">
            <button type="button" class="secondary" id="schedule-regular-save-button" ${editable ? '' : 'disabled'}>${buttonText}</button>
          </div>
        </div>
      </section>
    `;
  }

  function fundraisingWindowLengthOptionsHtml(selectedMinutes = 120) {
    const selected = fundraisingWindowLengthMinutes(selectedMinutes);
    const options = [30, 60, 90, 120, 150, 180, 210, 240, 300, 360, 480, 600, 720];
    if (!options.includes(selected)) options.push(selected);
    options.sort((a, b) => a - b);
    return options.map((minutes) => `<option value="${minutes}"${minutes === selected ? ' selected' : ''}>${minutes} min</option>`).join('');
  }

  function renderFundraisingWindowControls(schedule = {}, slot = {}, editable = false) {
    const existing = fundraisingWindowForSlot(schedule, slot.key);
    const startMinutes = existing ? existing.startMinutes : Number(slot.minutes || 0);
    const lengthMinutes = existing ? existing.endMinutes - existing.startMinutes : 120;
    const priority = existing ? existing.priority : 'open';
    const note = existing ? existing.note : '';
    const buttonText = existing ? 'Update fundraising window' : 'Add fundraising window';
    return `
      <section class="schedule-fundraising-window-panel" aria-label="Fundraising window">
        <div class="schedule-fundraising-window-head">
          <strong>Fundraising window</strong>
          <span>Marks time that may be used for pledge programming. Strategy may recommend one title, several titles, only part of the window, or none of it.</span>
        </div>
        <div class="schedule-fundraising-window-grid">
          <label class="filter-field">
            <span class="filter-label">Starts</span>
            <input type="text" value="${utils.escapeHtml(utils.minutesToLabel(startMinutes))}" readonly>
          </label>
          <label class="filter-field">
            <span class="filter-label">Available time</span>
            <select id="schedule-fundraising-window-length" ${editable ? '' : 'disabled'}>${fundraisingWindowLengthOptionsHtml(lengthMinutes)}</select>
          </label>
          <label class="filter-field">
            <span class="filter-label">Planning intent</span>
            <select id="schedule-fundraising-window-priority" ${editable ? '' : 'disabled'}>
              <option value="open"${priority === 'open' ? ' selected' : ''}>Open to pledge</option>
              <option value="prefer"${priority === 'prefer' ? ' selected' : ''}>Prefer pledge</option>
              <option value="commit"${priority === 'commit' ? ' selected' : ''}>Commit to pledge</option>
            </select>
          </label>
          <label class="filter-field search-grow">
            <span class="filter-label">Note</span>
            <input id="schedule-fundraising-window-note" type="text" value="${utils.escapeHtml(note)}" placeholder="Optional planning note" ${editable ? '' : 'disabled'}>
          </label>
          <div class="schedule-fundraising-window-actions">
            <button type="button" class="primary" id="schedule-fundraising-window-save-button" ${editable ? '' : 'disabled'}>${buttonText}</button>
            ${existing ? `<button type="button" class="ghost danger" id="schedule-fundraising-window-remove-button" ${editable ? '' : 'disabled'}>Remove window</button>` : ''}
          </div>
        </div>
      </section>
    `;
  }

  // Only replace the recommendations when newly loaded evidence changes them.
  // Leave the rest of the picker, including unsaved inputs, untouched.
  function refreshScheduleAdvisorPanel(schedule,slot,currentPlacement,advisorEvidence) {
    const host = document.getElementById('schedule-placeholder-controls');
    const current = host?.querySelector('.schedule-advisor-panel');
    if (!current) return;
    const expanded = new Set([...current.querySelectorAll('details[data-advisor-report-topic][open]')].map(node=>node.dataset.advisorReportTopic));
    const template = document.createElement('template');
    template.innerHTML = renderScheduleAdvisorPanel(schedule,slot,currentPlacement,advisorEvidence);
    const next = template.content.firstElementChild;
    if (!next) return;
    current.replaceWith(next);
    next.querySelectorAll('details[data-advisor-report-topic]').forEach(node=>{if (expanded.has(node.dataset.advisorReportTopic)) node.open = true;});
    bindScheduleAdvisorTopicButtons();
    setupScheduleAdvisorMasonry();
  }

  function refreshSelectedSlotRescue() {
    if (!els.scheduleProgramModal || els.scheduleProgramModal.classList.contains('hidden')) return;
    const schedule=getActiveSchedule(), slot=state.selectedScheduleSlot;
    if (schedule && slot) renderScheduleSlotRescue(schedule,slot,findPlacementForSlot(schedule,slot.key),canScheduleEdit());
  }

  function syncPlanningControls(schedule = {}, slot = {}, currentPlacement = null, editable = false, advisorEvidence = null) {
    const host = document.getElementById('schedule-placeholder-controls');
    if (!host) return;
    const scope = [schedule.id,slot.dateKey,slot.minutes].join('|');
    const expanded = new Set(host.dataset.advisorReportScope === scope ? [...host.querySelectorAll('details[data-advisor-report-topic][open]')].map(node=>node.dataset.advisorReportTopic) : []);
    host.dataset.advisorReportScope = scope;
    host.innerHTML = renderScheduleAdvisorPanel(schedule, slot, currentPlacement, advisorEvidence)
      + renderFundraisingWindowControls(schedule, slot, editable)
      + renderPlaceholderControls(currentPlacement, editable)
      + renderRegularScheduleControls(currentPlacement, editable);
    host.querySelectorAll('details[data-advisor-report-topic]').forEach(node=>{if (expanded.has(node.dataset.advisorReportTopic)) node.open = true;});
    setupScheduleAdvisorMasonry();
  }

  function placementHasConfirmedImportedResult(placement = {}) {
    if (!placement) return false;
    if (placementHasImportedAiring(placement, placement.dateKey, placement.startMinutes)) return true;
    if (state.scheduleImportedAiringsLoadedAt && Array.isArray(state.scheduleImportedAiringsCache)) return false;
    return Boolean(placement?.importedFromReport && utils.normalizeText(placement?.sourceAiringHash || ''));
  }

  function renderManualResultControls(currentPlacement = null, editable = false, { preserveInputs = false } = {}) {
    const panel = els.scheduleManualResultPanel;
    if (!panel) return;
    const eligible = Boolean(currentPlacement && !currentPlacement.isNonPledge && !isPlaceholderPlacement(currentPlacement));
    panel.classList.toggle('hidden', !eligible);
    if (!eligible) return;
    const imported = placementHasConfirmedImportedResult(currentPlacement);
    const manual = placementHasManualResult(currentPlacement);
    if (els.scheduleManualResultDollars) {
      if (!preserveInputs) els.scheduleManualResultDollars.value = manual ? String(placementManualResultDollars(currentPlacement)) : '0';
      els.scheduleManualResultDollars.disabled = !editable || imported;
    }
    if (els.scheduleManualResultPledges) {
      if (!preserveInputs) els.scheduleManualResultPledges.value = manual ? String(Number(currentPlacement.manualPledgeCount || 0) || 0) : '0';
      els.scheduleManualResultPledges.disabled = !editable || imported;
    }
    if (els.scheduleManualResultSaveButton) els.scheduleManualResultSaveButton.disabled = !editable || imported;
    if (els.scheduleManualResultClearButton) {
      els.scheduleManualResultClearButton.disabled = !editable || !manual || imported;
      els.scheduleManualResultClearButton.classList.toggle('hidden', !manual || imported);
    }
    if (els.scheduleManualResultStatus) {
      if (imported) {
        els.scheduleManualResultStatus.textContent = 'A pledge-report result is already attached to this airing. Imported results are authoritative.';
      } else if (manual) {
        els.scheduleManualResultStatus.textContent = `Manual result saved: ${utils.formatMoney(placementManualResultDollars(currentPlacement))}, ${utils.formatCount(Number(currentPlacement.manualPledgeCount || 0) || 0)} pledge${Number(currentPlacement.manualPledgeCount || 0) === 1 ? '' : 's'}.`;
      } else {
        els.scheduleManualResultStatus.textContent = 'No pledge-report result is attached to this airing. $0 and 0 pledges are valid completed results.';
      }
    }
  }

  async function saveManualResultToSelectedPlacement() {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to enter results.', 'bad'); return false; }
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    const placement = schedule && slot ? findPlacementForSlot(schedule, slot.key) : null;
    if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement)) {
      showScheduleModalWarning('Select a scheduled pledge program before entering a manual result.', 'warn');
      return false;
    }
    if (placementHasConfirmedImportedResult(placement)) {
      showScheduleModalWarning('This airing already has a pledge-report result. The imported result remains authoritative.', 'warn');
      return false;
    }
    const dollars = Number(els.scheduleManualResultDollars?.value);
    const pledges = Number(els.scheduleManualResultPledges?.value);
    if (!Number.isFinite(dollars) || dollars < 0) {
      showScheduleModalWarning('Broadcast dollars must be zero or greater.', 'warn');
      els.scheduleManualResultDollars?.focus?.();
      return false;
    }
    if (!Number.isFinite(pledges) || pledges < 0 || !Number.isInteger(pledges)) {
      showScheduleModalWarning('Pledges must be a whole number zero or greater.', 'warn');
      els.scheduleManualResultPledges?.focus?.();
      return false;
    }
    recordScheduleUndo(schedule, `save manual result for ${placement.programTitle}`);
    placement.manualResultRecorded = true;
    placement.manualBroadcastDollars = Math.round(dollars * 100) / 100;
    placement.manualPledgeCount = Math.trunc(pledges);
    placement.manualResultUpdatedAt = new Date().toISOString();
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderScheduleForm();
    renderHomeDriveSummary();
    renderScheduledProgramDetails();
    renderProgramPicker();
    setNotice(`Saved manual result for ${placement.programTitle}: ${utils.formatMoney(placement.manualBroadcastDollars)}, ${utils.formatCount(placement.manualPledgeCount)} pledge${placement.manualPledgeCount === 1 ? '' : 's'}.`);
    showScheduleModalWarning('Manual result saved. This airing now counts as updated.', 'ok');
    return true;
  }

  async function clearManualResultFromSelectedPlacement() {
    if (!canScheduleEdit()) return false;
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    const placement = schedule && slot ? findPlacementForSlot(schedule, slot.key) : null;
    if (!placement || !placementHasManualResult(placement)) return false;
    recordScheduleUndo(schedule, `clear manual result for ${placement.programTitle}`);
    placement.manualResultRecorded = false;
    placement.manualBroadcastDollars = 0;
    placement.manualPledgeCount = 0;
    placement.manualResultUpdatedAt = '';
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderScheduleForm();
    renderHomeDriveSummary();
    renderScheduledProgramDetails();
    renderProgramPicker();
    setNotice(`Cleared the manual result for ${placement.programTitle}.`);
    showScheduleModalWarning('Manual result cleared. This airing is waiting for a result again.', 'warn');
    return true;
  }

  function renderProgramPicker(options = {}) {
    const resultsOnly = options.resultsOnly === true;
    const evidenceOnly = options.evidenceOnly === true;
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    if (!(schedule && slot)) return;
    const editable = canScheduleEdit();
    state.scheduleNonPledgeMode = false;
    void ensureScheduleAiringHistoryLoaded();
    ensureScheduleAdvisorPeers();
    if (!resultsOnly && !evidenceOnly) populateScheduleTopicSelect();
    els.scheduleSlotLabel.textContent = slotLabel(slot.dateKey, slot.minutes);
    if (els.scheduleProgramSearch) {
      if (els.scheduleProgramSearch.value !== (state.scheduleProgramQuery || '')) els.scheduleProgramSearch.value = state.scheduleProgramQuery || '';
      els.scheduleProgramSearch.disabled = !editable;
    }
    if (els.scheduleProgramTopicSelect) {
      els.scheduleProgramTopicSelect.value = state.scheduleProgramTopicFilter || '';
      els.scheduleProgramTopicSelect.disabled = !editable;
    }
    const usingNonPledge = false;
    if (els.scheduleFilterUnaired) {
      els.scheduleFilterUnaired.checked = Boolean(state.scheduleFilterUnaired);
      els.scheduleFilterUnaired.disabled = !editable || usingNonPledge;
    }
    if (els.scheduleFilterRightsStartYear) {
      els.scheduleFilterRightsStartYear.checked = Boolean(state.scheduleFilterRightsStartYear);
      els.scheduleFilterRightsStartYear.disabled = !editable;
    }
    if (els.scheduleFilterTopEarner) {
      els.scheduleFilterTopEarner.checked = Boolean(state.scheduleFilterTopEarner);
      els.scheduleFilterTopEarner.disabled = !editable || usingNonPledge;
    }
    ensureScheduleAdvisorFilterControl(editable);
    const advisorEvidence = scheduleAdvisorEvidence(schedule, slot);
    const matches = scheduleProgramMatches(state.scheduleProgramQuery || '', state.scheduleProgramTopicFilter || '', slot.dateKey, advisorEvidence);
    const hasTopic = Boolean(utils.normalizeLookupKey(state.scheduleProgramTopicFilter || ''));
    const selectedTopicEvidence = hasTopic && scheduleAdvisorTopicStats(schedule,slot,advisorEvidence).find(t=>utils.normalizeLookupKey(t.topic)===utils.normalizeLookupKey(state.scheduleProgramTopicFilter));
    const exploratoryTopic = hasTopic && !selectedTopicEvidence && scheduleAdvisorExploration(schedule,slot,advisorEvidence,scheduleAdvisorTopicStats(schedule,slot,advisorEvidence)).find(t=>utils.normalizeLookupKey(t.topic)===utils.normalizeLookupKey(state.scheduleProgramTopicFilter));
    const topicHeading = selectedTopicEvidence ? (selectedTopicEvidence.kind==='local'?'Programs for supported topic':'Programs worth testing — external evidence') : exploratoryTopic?'Programs worth testing — related daypart':'Browse programs';
    const topicBasis = selectedTopicEvidence ? (selectedTopicEvidence.kind==='local'?'WNMU topic history supports this slot.':'External topic evidence supports exploration; not a WNMU revenue forecast.') : exploratoryTopic?'Related daypart evidence only; different weekday or season. Not a proven slot performer.':'Insufficient comparable evidence for a recommendation; manual browsing remains available.';
    const hasSearch = utils.normalizeLookupKey(state.scheduleProgramQuery || '').length >= scheduleSearchMinChars();
    const hasExtraFilters = Boolean(state.scheduleFilterUnaired || state.scheduleFilterRightsStartYear || state.scheduleFilterTopEarner || state.scheduleFilterNewThisFundraiser);
    const sourceCount = scheduleLookupEntries(usingNonPledge).length;
    const currentPlacement = findPlacementForSlot(schedule, slot.key);
    if (evidenceOnly) {
      refreshScheduleAdvisorPanel(schedule,slot,currentPlacement,advisorEvidence);
      renderManualResultControls(currentPlacement,editable,{preserveInputs:true});
    } else if (resultsOnly) {
      const activeTopic = utils.normalizeLookupKey(state.scheduleProgramTopicFilter || '');
      document.querySelectorAll('#schedule-placeholder-controls [data-schedule-advisor-topic]').forEach(button=>{
        button.closest('.schedule-advisor-card')?.classList.toggle('active',Boolean(activeTopic && utils.normalizeLookupKey(button.dataset.scheduleAdvisorTopic)===activeTopic));
      });
    } else {
      syncPlanningControls(schedule, slot, currentPlacement, editable, advisorEvidence);
      bindScheduleAdvisorTopicButtons();
      renderManualResultControls(currentPlacement, editable);
      renderScheduleSlotRescue(schedule, slot, currentPlacement, editable);
    }

    if (!resultsOnly && !evidenceOnly) {
      if (!editable) {
        showScheduleModalWarning('Viewer mode. Sign in as admin to create, move, remove, or edit scheduled programs.', 'warn');
      } else if (state.scheduleModalWarning?.text) {
        showScheduleModalWarning(state.scheduleModalWarning.text, state.scheduleModalWarning.type || 'warn');
      } else {
        showScheduleModalWarning('', '');
      }
    }

    if (usingNonPledge && state.nonPledgeLoadState === 'loading') {
      els.scheduleProgramResults.innerHTML = '<div class="schedule-hint">Checking the WNMU Program Library for non-pledge titles…</div>';
    } else if (usingNonPledge && state.nonPledgeLoadState === 'missing') {
      els.scheduleProgramResults.innerHTML = '<div class="schedule-hint">No readable WNMU Program Library source was found. Add a source name in config.js if this app is pointing at the wrong table or view.</div>';
    } else if (usingNonPledge && state.nonPledgeLoadState === 'error') {
      els.scheduleProgramResults.innerHTML = '<div class="schedule-hint">The WNMU Program Library could not be read right now.</div>';
    } else if (!editable && !findPlacementForSlot(schedule, slot.key)) {
      els.scheduleProgramResults.innerHTML = '<div class="schedule-hint">Viewer mode. Empty slots cannot be edited until an admin signs in.</div>';
    } else if (!sourceCount) {
      els.scheduleProgramResults.innerHTML = `<div class="schedule-hint">No readable ${usingNonPledge ? 'Program Library' : 'pledge'} titles are loaded for scheduling right now.</div>`;
    } else if (!hasTopic && !hasSearch && !hasExtraFilters) {
      els.scheduleProgramResults.innerHTML = `<div class="schedule-hint">Choose a topic to browse, type ${scheduleSearchMinChars()}+ letter${scheduleSearchMinChars() === 1 ? '' : 's'} to match an existing ${usingNonPledge ? 'Program Library' : 'pledge'} title, or use the quick filters below.</div>`;
    } else if (!matches.length) {
      const filterBits = [];
      if (hasTopic) filterBits.push('topic');
      if (hasSearch) filterBits.push('title search');
      if (state.scheduleFilterUnaired) filterBits.push('unaired only');
      if (state.scheduleFilterRightsStartYear) filterBits.push(`rights start ${scheduleSlotYear(slot.dateKey) || 'this year'}`);
      if (state.scheduleFilterTopEarner) filterBits.push('top earner');
      if (state.scheduleFilterNewThisFundraiser) filterBits.push('new this fundraiser');
      const descriptor = filterBits.length ? filterBits.join(' + ') : 'this filter';
      els.scheduleProgramResults.innerHTML = hasTopic
        ? `<div class="schedule-recommendation-results-head"><button type="button" class="ghost schedule-recommendation-back" data-schedule-advisor-back>← Back to Best Fit topics</button><div><strong>${utils.escapeHtml(topicHeading)}: ${utils.escapeHtml(state.scheduleProgramTopicFilter || 'this topic')}</strong><span>No currently eligible library titles matched this topic and the active filters for ${utils.escapeHtml(slotLabel(slot.dateKey, slot.minutes))}.</span></div></div>`
        : `<div class="schedule-hint">No ${usingNonPledge ? 'Program Library' : 'database'} titles matched ${utils.escapeHtml(descriptor)}.</div>`;
    } else {
      const resultsHeading = hasTopic
        ? `<div class="schedule-recommendation-results-head"><button type="button" class="ghost schedule-recommendation-back" data-schedule-advisor-back>← Back to Best Fit topics</button><div><strong>${utils.escapeHtml(topicHeading)}: ${utils.escapeHtml(state.scheduleProgramTopicFilter || 'this topic')}</strong><span>${utils.escapeHtml(topicBasis)} Comparable title results first. ${utils.escapeHtml(slotLabel(slot.dateKey, slot.minutes))}.</span></div><span class="schedule-recommendation-count">${utils.escapeHtml(String(matches.length))} match${matches.length === 1 ? '' : 'es'}</span></div>`
        : '';
      els.scheduleProgramResults.innerHTML = resultsHeading + matches.map(({ row, rights, isNonPledge, fit }) => {
        const runtimeLabel = lengthMetaLabel(row);
        const rightsBegin = derive.rightsBegin(row) ? utils.formatDate(derive.rightsBegin(row)) : '—';
        const rightsEnd = derive.rightsEnd(row) ? utils.formatDate(derive.rightsEnd(row)) : '—';
        const topicText = derive.topicPrimary(row) || 'No topic';
        const dates = [...new Set([...airDatesForScheduleRow(row), ...(fit?.dates || [])])].sort().reverse();
        const fallback = derive.allAirDatesDisplay(row);
        const airDatesText = dates.length ? 'Air dates: '+dates.map(value=>utils.formatDate(value,value)).join(', ') : fallback && fallback!=='—'?'Air dates: '+fallback:airDatesSummaryForScheduleRow(row);
        const programLookupId = scheduleRowLookupId(row);
        const description = utils.normalizeText(derive.description(row));
        const descriptionHtml = '<span class="schedule-program-description">'+utils.escapeHtml(description || 'No description in library.')+'</span>';
        const performanceHtml = !isNonPledge ? scheduleAdvisorProgramPerformanceHtml(fit,row) : '';
        const performanceNotesHtml = !isNonPledge ? scheduleAdvisorProgramPerformanceHtml(fit,row,'notes') : '';
        return `
          <article class="schedule-program-match ${rights.ok ? '' : 'blocked'} ${isNonPledge ? 'external' : ''}">
            <div class="schedule-program-match-main" data-program-open-id="${utils.escapeHtml(programLookupId)}" tabindex="0" role="button">
              <div class="schedule-match-title-row"><strong class="schedule-match-title">${utils.escapeHtml(derive.title(row) || 'Untitled program')}</strong></div>
              <span class="schedule-program-match-meta">${utils.escapeHtml(runtimeLabel)} · ${utils.escapeHtml(derive.nola(row) || 'No NOLA')} · ${utils.escapeHtml(topicText)}</span>
              <span class="schedule-program-rights">Rights: ${utils.escapeHtml(rightsBegin)} → ${utils.escapeHtml(rightsEnd)}</span>
              ${performanceHtml}
              <span class="schedule-program-air-dates">${utils.escapeHtml(airDatesText)}</span>
              ${descriptionHtml}
              ${performanceNotesHtml}
              ${rights.ok ? '' : `<span class="schedule-program-warning">Not available on ${utils.escapeHtml(utils.formatDate(slot.dateKey))}</span>`}
            </div>
            <div class="schedule-program-match-actions">
              <button type="button" class="primary schedule-program-assign-button" data-program-id="${utils.escapeHtml(programLookupId)}" data-rights-ok="${rights.ok ? 'true' : 'false'}" data-rights-reason="${utils.escapeHtml(rights.reason || '')}" ${editable ? '' : 'disabled'}>Schedule</button>
            </div>
          </article>
        `;
      }).join('');
    }

    updateScheduleAssignmentNote(editable,slot);
    if (resultsOnly || evidenceOnly) return;

    if (currentPlacement) {
      const placeholder = isPlaceholderPlacement(currentPlacement);
      const regular = isRegularSchedulePlacement(currentPlacement);
      const note = placementScheduleNote(currentPlacement);
      const titleHtml = placeholder
        ? `<strong>${utils.escapeHtml(placeholderTitle(currentPlacement))}</strong>`
        : regular
          ? `<strong>${utils.escapeHtml(currentPlacement.programTitle || 'Regular program')}</strong>`
          : renderProgramTitleLink(currentPlacement.isNonPledge ? '' : currentPlacement.programId, currentPlacement.programTitle, { className: 'schedule-selected-title-link' });
      const typeLabel = placeholder ? 'placeholder' : (regular ? 'regular · not for pledge' : '');
      els.scheduleSelectedPreview.innerHTML = `<div class="schedule-selected-card ${placeholder ? 'placeholder' : ''}${regular ? ' regular' : ''}">${titleHtml}<div>${utils.escapeHtml(String(currentPlacement.lengthMinutes))} min${typeLabel ? ` · ${utils.escapeHtml(typeLabel)}` : ''}</div>${note ? `<div class="schedule-selected-note">${utils.escapeHtml(note)}</div>` : ''}</div>`;
      if (els.scheduleClearPlacementButton) {
        els.scheduleClearPlacementButton.disabled = !editable;
        els.scheduleClearPlacementButton.classList.toggle('hidden', !editable);
      }
      if (els.scheduleCopyPlacementButton) els.scheduleCopyPlacementButton.disabled = !editable;
    } else {
      els.scheduleSelectedPreview.innerHTML = '<div class="schedule-hint">No program assigned to this slot yet.</div>';
      if (els.scheduleClearPlacementButton) { els.scheduleClearPlacementButton.disabled = true; els.scheduleClearPlacementButton.classList.add('hidden'); }
      if (els.scheduleCopyPlacementButton) els.scheduleCopyPlacementButton.disabled = true;
    }
    if (els.scheduleBreakModeSelect) {
      const placeholder = isPlaceholderPlacement(currentPlacement);
      const nonPledge = Boolean(currentPlacement?.isNonPledge);
      const currentRow = (!placeholder && !nonPledge && currentPlacement) ? scheduleProgramRowForPlacement(currentPlacement) : null;
      const detailKey = currentPlacement ? scheduleDetailKeyForPlacement(currentPlacement) : '';
      const detailCache = detailKey ? state.scheduleDetailCache?.[detailKey] : null;
      const explicitMode = (placeholder || nonPledge) ? '' : calendarPlacementBreakMode(schedule, currentPlacement || {});
      const currentSupportsMode = explicitMode
        ? true
        : (currentRow ? scheduleRowSupportsBreakMode(currentRow, detailCache?.detail || null) : true);
      const mode = explicitMode || defaultBreakModeForMinutes(slot.minutes);
      els.scheduleBreakModeSelect.value = (placeholder || nonPledge) ? BREAK_MODES.PHONES_STAFFED : mode;
      els.scheduleBreakModeSelect.disabled = !editable || placeholder || nonPledge || Boolean(currentPlacement && !currentSupportsMode);
      els.scheduleBreakModeSelect.closest('.schedule-break-mode-row')?.classList.toggle('hidden', placeholder || nonPledge);
      if (currentPlacement && currentRow && !explicitMode && !detailCache?.loaded && !detailCache?.loading) {
        void ensureScheduledDetailsBatch([detailKey]).then(() => {
          if (!els.scheduleProgramModal?.classList.contains('hidden')) renderProgramPicker();
        });
      }
    }
    if (els.schedulePastePlacementButton) els.schedulePastePlacementButton.disabled = !editable || !hasScheduleClipboard();

  }


  function updateScheduleAssignmentNote(editable,slot) {
    if (els.scheduleAssignmentNote) {
      if (!editable) {
        els.scheduleAssignmentNote.textContent = 'Viewer mode is read-only. Rights dates are shown so you can still review what fits this slot.';
      } else if (state.scheduleFilterUnaired || state.scheduleFilterRightsStartYear || state.scheduleFilterTopEarner || state.scheduleFilterNewThisFundraiser) {
        const notes = [];
        if (state.scheduleFilterUnaired) notes.push('unaired only');
        if (state.scheduleFilterRightsStartYear) notes.push(`rights begin in ${scheduleSlotYear(slot.dateKey) || 'this year'}`);
        if (state.scheduleFilterTopEarner) notes.push('top earners only');
        if (state.scheduleFilterNewThisFundraiser) notes.push('new this fundraiser');
        els.scheduleAssignmentNote.textContent = `Quick filters active: ${notes.join(' · ')}.`;
      } else {
        els.scheduleAssignmentNote.textContent = 'Selecting a program places a block sized to that title’s actual runtime when available. Rights are checked against the slot date.';
      }
    }
  }

  async function saveActiveScheduleDraft(options = {}) {
    if (!canScheduleEdit()) { setNotice('Sign in as admin to edit fundraiser calendars.', 'warn'); return false; }
    const schedule = getActiveSchedule();
    const nextDayStartMinutes = -60;
    const nextDayEndMinutes = 1560;
    const field=options.financialField||'';
    const editOnline=!schedule||field==='online';
    const editMail=!schedule||field==='mail';
    const editGoal=!schedule||field==='goal';
    const nextOnlineDollars=editOnline?Number(els.fundraiserOnlineInput?.value||0)||0:Number(schedule.onlineDollars||0);
    const nextMailDollars=editMail?Number(els.fundraiserMailInput?.value||0)||0:Number(schedule.mailDollars||0);
    const mailEntered=Boolean(els.fundraiserMailInput?.value?.trim());
    const nextGoalDollars=editGoal?Number(els.fundraiserGoalInput?.value||0)||0:Number(schedule.goalDollars||0);
    const fallbackStartDate = schedule?.startDate || state.scheduleDraft.startDate || '';
    const fallbackEndDate = schedule?.endDate || state.scheduleDraft.endDate || '';
    const startDate = els.fundraiserStartInput?.value || fallbackStartDate;
    const endDate = els.fundraiserEndInput?.value || fallbackEndDate;
    const rawTitle = (els.fundraiserTitleInput?.value || '').trim();
    const title = rawTitle || defaultScheduleTitle(startDate, endDate);

    if (!schedule) {
      state.scheduleDraft.title = rawTitle;
      state.scheduleDraft.startDate = startDate;
      state.scheduleDraft.endDate = endDate;
      state.scheduleDraft.dayStartMinutes = nextDayStartMinutes;
      state.scheduleDraft.dayEndMinutes = nextDayEndMinutes;
      state.scheduleDraft.dayStartHour = Math.floor(nextDayStartMinutes / 60);
      state.scheduleDraft.dayEndHour = Math.floor(nextDayEndMinutes / 60);
      state.scheduleDraft.onlineDollars = nextOnlineDollars;
      state.scheduleDraft.mailDollars = nextMailDollars;
      state.scheduleDraft.goalDollars = nextGoalDollars;
      return true;
    }

    if (!startDate || !endDate) {
      if (!options.silent) setNotice('A fundraiser needs both a start date and an end date.', 'warn');
      return false;
    }
    if (new Date(`${endDate}T00:00:00`) < new Date(`${startDate}T00:00:00`)) {
      if (!options.silent) setNotice('The fundraiser end date cannot be earlier than the start date.', 'warn');
      return false;
    }
    const titleChanged = schedule.title !== title;
    const dateRangeChanged = schedule.startDate !== startDate || schedule.endDate !== endDate;
    const windowChanged = Number(schedule.dayStartMinutes) !== nextDayStartMinutes || Number(schedule.dayEndMinutes) !== nextDayEndMinutes;
    const nextMailTracked=editMail?(mailEntered?true:(endDate<utils.dateKeyFromDate(new Date())?false:undefined)):(schedule.mailTracked??schedule.meta?.mailTracked);
    const patch={};
    if(field==='online'){patch.onlineDollars=nextOnlineDollars;patch.onlineTracked=Boolean(els.fundraiserOnlineInput?.value?.trim());}
    if(field==='mail'){patch.mailDollars=nextMailDollars;patch.mailTracked=nextMailTracked??null;}
    if(field==='goal')patch.goalDollars=nextGoalDollars;
    const moneyChanged=Object.keys(patch).length>0;
    const financialEdit=moneyChanged?{expectedRevision:Number(schedule.meta?.financialRevision||0),patch}:null;
    if (titleChanged || dateRangeChanged || windowChanged || moneyChanged) recordScheduleUndo(schedule, 'edit fundraiser settings');
    schedule.title = title;
    schedule.startDate = startDate;
    schedule.endDate = endDate;
    schedule.dayStartMinutes = nextDayStartMinutes;
    schedule.dayEndMinutes = nextDayEndMinutes;
    schedule.dayStartHour = Math.floor(schedule.dayStartMinutes / 60);
    schedule.dayEndHour = Math.floor(schedule.dayEndMinutes / 60);
    schedule.onlineDollars = nextOnlineDollars;
    schedule.mailDollars = nextMailDollars;
    schedule.meta={...(schedule.meta||{})};
    if(nextMailTracked===undefined){delete schedule.mailTracked;delete schedule.meta.mailTracked;}else{schedule.mailTracked=nextMailTracked;schedule.meta.mailTracked=nextMailTracked;}
    schedule.goalDollars = nextGoalDollars;
    state.scheduleDraft.title = title;
    state.scheduleDraft.startDate = startDate;
    state.scheduleDraft.endDate = endDate;
    state.scheduleDraft.dayStartMinutes = schedule.dayStartMinutes;
    state.scheduleDraft.dayEndMinutes = schedule.dayEndMinutes;
    state.scheduleDraft.dayStartHour = schedule.dayStartHour;
    state.scheduleDraft.dayEndHour = schedule.dayEndHour;
    state.scheduleDraft.onlineDollars = nextOnlineDollars;
    state.scheduleDraft.mailDollars = nextMailDollars;
    state.scheduleDraft.goalDollars = nextGoalDollars;
    const forcePersist = Boolean(options.forcePersist);
    if (!(titleChanged || dateRangeChanged || windowChanged || moneyChanged || forcePersist)) return true;
    try {
      const remoteSaved = await persistSchedules(schedule, { requireRemote: moneyChanged, financialEdit });
      if (moneyChanged && !remoteSaved) {
        renderScheduleForm();
        renderHomeDriveSummary();
        setNotice('Manual fundraiser dollars were NOT saved to Supabase. Refreshing or switching browsers may lose these values. Check Supabase sync before continuing.', 'bad');
        return false;
      }
    } catch (error) {
      if(moneyChanged) {try{await loadSchedules();}catch(_reloadError){}}
      renderScheduleForm();
      renderHomeDriveSummary();
      setNotice(`Manual fundraiser dollars were NOT saved to Supabase. ${error.message || ''}`.trim(), 'bad');
      return false;
    }
    renderScheduleList();
    renderScheduleForm();
    renderHomeDriveSummary();
    if (dateRangeChanged || windowChanged || moneyChanged) renderScheduleGrid();
    if (!options.silent) {
      const actionLabel = titleChanged && !(dateRangeChanged || windowChanged) ? 'Renamed' : 'Saved';
      setNotice(`${actionLabel} fundraiser calendar ${schedule.title}. ${state.scheduleSyncMessage}`);
    }
    return true;
  }

  async function createOrUpdateScheduleFromDraft() {
    if (!canScheduleEdit()) { setNotice('Sign in as admin to build or edit fundraiser schedules.', 'warn'); return; }
    const activeSchedule = getActiveSchedule();
    if (activeSchedule) {
      const saved = await saveActiveScheduleDraft({ silent: true, forcePersist: true });
      if (saved) {
        setNotice(`Saved existing fundraiser ${activeSchedule.title || 'Untitled fundraiser'}. To create a blank fundraiser, click New blank fundraiser first.`);
      }
      return;
    }
    const startDate = els.fundraiserStartInput.value;
    const endDate = els.fundraiserEndInput.value;
    const title = (els.fundraiserTitleInput.value || '').trim();
    if (!startDate || !endDate) {
      setNotice('A fundraiser needs both a start date and an end date.', 'warn');
      return;
    }
    if (new Date(`${endDate}T00:00:00`) < new Date(`${startDate}T00:00:00`)) {
      setNotice('The fundraiser end date cannot be earlier than the start date.', 'warn');
      return;
    }
    const existingSameRange = bestScheduleForDateRange(startDate, endDate);
    if (existingSameRange) {
      activateScheduleById(existingSameRange.id, { focusCalendar: true });
      setNotice(`A fundraiser already exists for ${utils.formatDate(startDate)} – ${utils.formatDate(endDate)}. Opened ${existingSameRange.title || 'that fundraiser'} instead of creating a duplicate.`, 'warn');
      return;
    }
    const schedule = createScheduleRecord({
      title,
      startDate,
      endDate,
      dayStartHour: constants.DEFAULT_DAY_START_HOUR,
      dayEndHour: constants.DEFAULT_DAY_END_HOUR,
      onlineDollars: Number(els.fundraiserOnlineInput?.value || 0) || 0,
      mailDollars: Number(els.fundraiserMailInput?.value || 0) || 0,
      meta: els.fundraiserMailInput?.value?.trim()?{mailTracked:true}:endDate<utils.dateKeyFromDate(new Date())?{mailTracked:false}:{},
      goalDollars: Number(els.fundraiserGoalInput?.value || 0) || 0
    });
    state.schedules.unshift(schedule);
    applyScheduleToView(schedule);
    await persistSchedules(schedule);
    renderAll();
    setNotice(`Built blank fundraiser calendar ${schedule.title}. ${state.scheduleSyncMessage}`);
  }

  function toggleBreakInfoComplete(placementId, checked) {
    const schedule = getActiveSchedule();
    const placement = schedule && findPlacementById(schedule, placementId);
    if (!placement || Boolean(placement.breakInfoComplete) === Boolean(checked)) return;
    recordScheduleUndo(schedule, `${checked ? 'mark' : 'unmark'} ${placement.programTitle} break info complete`);
    placement.breakInfoComplete = checked;
    void persistSchedules(schedule);
    renderScheduleGrid();
    renderScheduledProgramDetails();
  }

  function toggleTransferred(placementId, checked) {
    const schedule = getActiveSchedule();
    if (!schedule) return;
    const placement = findPlacementById(schedule, placementId);
    if (!placement) return;
    if (Boolean(placement.transferredToStation) === Boolean(checked)) return;
    recordScheduleUndo(schedule, `${checked ? 'mark' : 'unmark'} ${placement.programTitle} as scheduled`);
    placement.transferredToStation = checked;
    void persistSchedules(schedule);
    renderScheduleGrid();
    renderScheduledProgramDetails();
  }

  async function saveFundraisingWindowToSelectedSlot(closeAfter = false) {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to add fundraising windows.', 'bad'); return false; }
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    if (!schedule || !slot) return false;
    const existing = fundraisingWindowForSlot(schedule, slot.key);
    const dateKey = existing?.dateKey || slot.dateKey;
    const startMinutes = Number(existing?.startMinutes ?? slot.minutes);
    const lengthMinutes = fundraisingWindowLengthMinutes(document.getElementById('schedule-fundraising-window-length')?.value || 120);
    const endMinutes = startMinutes + lengthMinutes;
    if (endMinutes > 1440) {
      showScheduleModalWarning('A fundraising window cannot cross midnight. Add a second window after midnight on the next calendar date.', 'warn');
      return false;
    }
    const candidate = {
      id: existing?.id || utils.makeId('pledge-window'),
      dateKey,
      startMinutes,
      endMinutes,
      priority: normalizeFundraisingWindowPriority(document.getElementById('schedule-fundraising-window-priority')?.value || existing?.priority || 'open'),
      note: utils.normalizeText(document.getElementById('schedule-fundraising-window-note')?.value || '')
    };
    if (fundraisingWindowOverlaps(schedule, candidate, existing?.id || '')) {
      showScheduleModalWarning('That fundraising window overlaps another fundraising window on the same date. Adjust or remove the other window first.', 'warn');
      return false;
    }
    recordScheduleUndo(schedule, `${existing ? 'update' : 'add'} fundraising window`);
    schedule.fundraisingWindows = normalizedFundraisingWindows(schedule).filter((window) => window.id !== candidate.id);
    schedule.fundraisingWindows.push(candidate);
    schedule.fundraisingWindows.sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.startMinutes - b.startMinutes);
    schedule.meta = { ...(schedule.meta || {}), fundraisingWindowPlanning: true };
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    setNotice(`${existing ? 'Updated' : 'Added'} fundraising window at ${slotLabel(dateKey, startMinutes)} for ${lengthMinutes} minutes · ${fundraisingWindowPriorityLabel(candidate.priority)}. ${state.scheduleSyncMessage}`);
    if (closeAfter) closeScheduleModal();
    return true;
  }

  async function removeFundraisingWindowFromSelectedSlot(closeAfter = false) {
    if (!canScheduleEdit()) return false;
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    const existing = schedule && slot ? fundraisingWindowForSlot(schedule, slot.key) : null;
    if (!schedule || !existing) return false;
    recordScheduleUndo(schedule, 'remove fundraising window');
    schedule.fundraisingWindows = normalizedFundraisingWindows(schedule).filter((window) => window.id !== existing.id);
    schedule.meta = { ...(schedule.meta || {}), fundraisingWindowPlanning: true };
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    setNotice(`Removed fundraising window at ${slotLabel(existing.dateKey, existing.startMinutes)}. ${state.scheduleSyncMessage}`);
    if (closeAfter) closeScheduleModal();
    return true;
  }

  async function savePlaceholderToSelectedSlot(closeAfter = true) {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to add placeholders.', 'bad'); return false; }
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    if (!schedule || !slot) return false;
    const title = utils.normalizeText(document.getElementById('schedule-placeholder-title')?.value || state.scheduleProgramQuery || '');
    if (!title) {
      showScheduleModalWarning('Type a placeholder title first.', 'warn');
      document.getElementById('schedule-placeholder-title')?.focus?.();
      return false;
    }
    const lengthMinutes = placeholderLengthMinutes(document.getElementById('schedule-placeholder-length')?.value || 60);
    const scheduleNote = utils.normalizeText(document.getElementById('schedule-placeholder-note')?.value || '');
    const slotCount = Math.max(1, Math.ceil(lengthMinutes / constants.DEFAULT_SLOT_MINUTES));
    const existing = findPlacementForSlot(schedule, slot.key);
    if (existing && !isPlaceholderPlacement(existing)) {
      showScheduleModalWarning('That slot already contains a scheduled program. Remove the scheduled block first (open it and choose Remove from schedule, or use Admin right-click → Delete scheduled block) if you really intend to remove it.', 'bad');
      return false;
    }
    const conflict=findPlacementOverlap(schedule,slot.dateKey,slot.minutes,slot.minutes+slotCount*constants.DEFAULT_SLOT_MINUTES,existing?.id||'');
    if (conflict) { showScheduleModalWarning('This block would overlap '+conflict.programTitle+'.','bad'); return false; }
    const base = {
      id: existing?.id || utils.makeId('placeholder'),
      placementType: 'placeholder',
      isPlaceholder: true,
      programId: '',
      programTitle: title,
      placeholderTitle: title,
      scheduleNote,
      lengthMinutes,
      dateKey: slot.dateKey,
      startMinutes: slot.minutes,
      endMinutes: slot.minutes + (slotCount * constants.DEFAULT_SLOT_MINUTES),
      startSlotKey: slot.key,
      breakMode: '',
      breakModeSource: '',
      liveBreakFlag: false,
      liveBreakNotes: '',
      isNonPledge: false,
      sourceName: '',
      sourceLabel: '',
      transferredToStation: existing?.transferredToStation || false
    };
    recordScheduleUndo(schedule, `${existing ? 'update' : 'add'} placeholder ${title}`);
    if (existing) Object.assign(existing, base);
    else schedule.placements.push(base);
    state.scheduleProgramQuery = title;
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    setNotice(`Added placeholder “${title}” at ${slotLabel(slot.dateKey, slot.minutes)}. ${state.scheduleSyncMessage}`);
    if (closeAfter) closeScheduleModal();
    return true;
  }

  async function saveRegularScheduleToSelectedSlot(closeAfter = true) {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to add regular-schedule blocks.', 'bad'); return false; }
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    if (!schedule || !slot) return false;
    const title = utils.normalizeText(document.getElementById('schedule-regular-title')?.value || '');
    if (!title) {
      showScheduleModalWarning('Type the regular-schedule program title first.', 'warn');
      document.getElementById('schedule-regular-title')?.focus?.();
      return false;
    }
    const lengthMinutes = placeholderLengthMinutes(document.getElementById('schedule-regular-length')?.value || 60);
    const scheduleNote = utils.normalizeText(document.getElementById('schedule-regular-note')?.value || '');
    const slotCount = Math.max(1, Math.ceil(lengthMinutes / constants.DEFAULT_SLOT_MINUTES));
    const existing = findPlacementForSlot(schedule, slot.key);
    if (existing && !isRegularSchedulePlacement(existing)) {
      showScheduleModalWarning('That slot already contains another scheduled block. Remove it first if you intend to replace it with regular programming.', 'bad');
      return false;
    }
    const conflict=findPlacementOverlap(schedule,slot.dateKey,slot.minutes,slot.minutes+slotCount*constants.DEFAULT_SLOT_MINUTES,existing?.id||'');
    if (conflict) { showScheduleModalWarning('This block would overlap '+conflict.programTitle+'.','bad'); return false; }
    const base = {
      id: existing?.id || utils.makeId('regular'),
      placementType: 'regular',
      isPlaceholder: false,
      programId: '',
      programTitle: title,
      placeholderTitle: '',
      scheduleNote,
      lengthMinutes,
      dateKey: slot.dateKey,
      startMinutes: slot.minutes,
      endMinutes: slot.minutes + (slotCount * constants.DEFAULT_SLOT_MINUTES),
      startSlotKey: slot.key,
      breakMode: '',
      breakModeSource: '',
      liveBreakFlag: false,
      liveBreakNotes: '',
      isNonPledge: true,
      sourceName: '',
      sourceLabel: 'Regular schedule',
      transferredToStation: false,
      manualResultRecorded: false,
      manualBroadcastDollars: 0,
      manualPledgeCount: 0,
      manualResultUpdatedAt: ''
    };
    recordScheduleUndo(schedule, `${existing ? 'update' : 'add'} regular program ${title}`);
    if (existing) Object.assign(existing, base);
    else schedule.placements.push(base);
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    setNotice(`${existing ? 'Updated' : 'Added'} regular / not-for-pledge program “${title}” at ${slotLabel(slot.dateKey, slot.minutes)}. ${state.scheduleSyncMessage}`);
    if (closeAfter) closeScheduleModal();
    return true;
  }

  function findProgramsForPlaceholder() {
    const title = utils.normalizeText(document.getElementById('schedule-placeholder-title')?.value || '');
    if (!title) {
      showScheduleModalWarning('Type a placeholder title first.', 'warn');
      document.getElementById('schedule-placeholder-title')?.focus?.();
      return false;
    }
    state.scheduleProgramQuery = title;
    if (els.scheduleProgramSearch) els.scheduleProgramSearch.value = title;
    renderProgramPicker({resultsOnly:true});
    showScheduleModalWarning(`Showing library matches for “${title}”. Pick Schedule to replace the placeholder with a real program.`, 'ok');
    return true;
  }

  async function assignProgramToSelectedSlot(programId, options = {}) {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to assign programs.', 'bad'); return; }
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    const row = getProgramRowById(programId);
    if (!schedule || !slot || !row) return;
    const isNonPledge = Boolean(options.isNonPledge || row?.__external_source_name);
    const rightsCheck = rightsCheckForDate(row, slot.dateKey);
    if (!rightsCheck.ok) {
      setNotice(rightsCheck.reason, 'warn');
      if (els.scheduleAssignmentNote) els.scheduleAssignmentNote.textContent = rightsCheck.reason;
      showScheduleModalWarning(rightsCheck.reason, 'bad');
      return;
    }
    const lengthMinutes = derive.runtimeMinutes(row) || derive.lengthBucket(row) || 30;
    const slotCount = Math.max(1, Math.ceil(Number(lengthMinutes) / constants.DEFAULT_SLOT_MINUTES));
    const existing = findPlacementForSlot(schedule, slot.key);
    const existingSameProgram = existing && !isPlaceholderPlacement(existing)
      && String(existing.programId || '').trim() === String(derive.programId(row) || '').trim();
    if (existing && !isPlaceholderPlacement(existing) && !existingSameProgram) {
      showScheduleModalWarning('That slot already contains a scheduled program. It will not be replaced. Remove the scheduled block first (open it and choose Remove from schedule, or use Admin right-click → Delete scheduled block).', 'bad');
      return;
    }
    const endMinutes = slot.minutes + (slotCount * constants.DEFAULT_SLOT_MINUTES);
    const conflict=findPlacementOverlap(schedule,slot.dateKey,slot.minutes,endMinutes,existing?.id||'');
    if (conflict) { showScheduleModalWarning('This program would overlap '+conflict.programTitle+'. Choose a different time or remove that block first.','bad'); return; }
    const defaultMode = defaultBreakModeForMinutes(slot.minutes);
    const selectedMode = normalizeBreakMode(els.scheduleBreakModeSelect?.value)
      || canonicalScheduleBreakMode(existing || {})
      || defaultMode;
    const existingExplicitMode = canonicalScheduleBreakMode(existing || {});
    const supportsBreakMode = !isNonPledge && (existingExplicitMode
      ? true
      : await resolveScheduleRowSupportsBreakMode(row));
    const effectiveMode = supportsBreakMode ? selectedMode : '';
    const breakModeSource = supportsBreakMode
      ? (existingExplicitMode
        ? (breakModeSourceValue(existing) || 'manual')
        : (selectedMode === defaultMode ? 'default' : 'manual'))
      : '';
    const base = {
      id: existing?.id || utils.makeId('place'),
      programId: scheduleRowLookupId(row),
      programTitle: derive.title(row),
      lengthMinutes,
      dateKey: slot.dateKey,
      startMinutes: slot.minutes,
      endMinutes,
      startSlotKey: slot.key,
      breakMode: effectiveMode,
      breakModeSource,
      liveBreakFlag: effectiveMode === BREAK_MODES.LIVE,
      liveBreakNotes: effectiveMode === BREAK_MODES.LIVE ? (existing?.liveBreakNotes || '') : '',
      isNonPledge,
      isPlaceholder: false,
      placementType: '',
      placeholderTitle: '',
      sourceName: row?.__external_source_name || '',
      sourceLabel: row?.__external_source_label || '',
      breakInfoComplete: existing?.breakInfoComplete || false,
      transferredToStation: existing?.transferredToStation || false
    };
    recordScheduleUndo(schedule, `schedule ${derive.title(row)}`);
    if (existing) Object.assign(existing, base);
    else schedule.placements.push(base);
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    setNotice(`Scheduled ${derive.title(row)} at ${slotLabel(slot.dateKey, slot.minutes)}. ${state.scheduleSyncMessage}`);
    closeScheduleModal();
  }

  async function clearSelectedPlacement() {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to remove programs.', 'bad'); return false; }
    const slot = state.selectedScheduleSlot;
    if (!slot) {
      showScheduleModalWarning('No scheduled block is selected.', 'warn');
      return false;
    }
    const removed = await deletePlacementFromContext(slot);
    if (removed) closeScheduleModal();
    return removed;
  }


  async function updateBreakMode() {
    if (!canScheduleEdit()) return;
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    if (!schedule || !slot) return;
    const target = findPlacementForSlot(schedule, slot.key);
    if (!target || isPlaceholderPlacement(target) || target.isNonPledge) return;
    const row = scheduleProgramRowForPlacement(target);
    if (!row || !(await resolveScheduleRowSupportsBreakMode(row))) return;
    const mode = normalizeBreakMode(els.scheduleBreakModeSelect?.value) || defaultBreakModeForMinutes(target.startMinutes);
    if (canonicalScheduleBreakMode(target) === mode) return;
    recordScheduleUndo(schedule, `change ${target.programTitle} break mode`);
    target.breakMode = mode;
    target.breakModeSource = 'manual';
    target.liveBreakFlag = mode === BREAK_MODES.LIVE;
    if (!target.liveBreakFlag) target.liveBreakNotes = '';
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    if (App.performanceUi?.refreshData) await App.performanceUi.refreshData({ silent: true });
    App.performanceUi?.renderAll?.();
  }

  function adjustZoom(delta) {
    state.scheduleView.zoom = Math.min(2.8, Math.max(0.12, Number((state.scheduleView.zoom + delta).toFixed(2))));
    renderScheduleGrid();
  }

  function adjustRange(kind, deltaHours) {
    const deltaMinutes = deltaHours * 60;
    const startMinutes = Number(state.scheduleView.dayStartMinutes ?? (state.scheduleView.dayStartHour * 60));
    const endMinutes = Number(state.scheduleView.dayEndMinutes ?? (state.scheduleView.dayEndHour * 60));
    if (kind === 'start') {
      state.scheduleView.dayStartMinutes = Math.max(-60, Math.min(startMinutes + deltaMinutes, endMinutes - 60,1380));
    } else {
      state.scheduleView.dayEndMinutes = Math.min(1560, Math.max(endMinutes + deltaMinutes, startMinutes + 60));
    }
    state.scheduleView.dayStartHour = Math.floor(state.scheduleView.dayStartMinutes / 60);
    state.scheduleView.dayEndHour = Math.floor(state.scheduleView.dayEndMinutes / 60);
    renderScheduleGrid();
    // The hour controls narrow the view, not the stored fundraiser.
  }

  async function movePlacement(placementId, targetDateKey, targetMinutes) {
    if (!canScheduleEdit()) { setNotice('Viewer mode. Sign in as admin to move scheduled programs.', 'warn'); return; }
    const schedule = getActiveSchedule();
    const placement = findPlacementById(schedule, placementId);
    const placeholder = isPlaceholderPlacement(placement);
    const regular = isRegularSchedulePlacement(placement);
    const row = (placeholder || regular) ? null : getProgramRowById(placement?.programId);
    if (!schedule || !placement || (!placeholder && !regular && !row)) return;
    if (!placeholder && !regular) {
      const rightsCheck = rightsCheckForDate(row, targetDateKey);
      if (!rightsCheck.ok) {
        setNotice(rightsCheck.reason, 'warn');
        showScheduleModalWarning(rightsCheck.reason, 'bad');
        return;
      }
    }
    const slotCount = Math.max(1, Math.ceil(Number(placement.lengthMinutes || 30) / constants.DEFAULT_SLOT_MINUTES));
    const occupiedTarget = findPlacementOverlap(schedule,targetDateKey,targetMinutes,targetMinutes+slotCount*constants.DEFAULT_SLOT_MINUTES,placement.id);
    if (occupiedTarget && occupiedTarget.id !== placement.id) {
      setNotice(`Cannot move ${placement.programTitle} onto ${occupiedTarget.programTitle}. Delete the existing target block first with Admin right-click → Delete scheduled block.`, 'warn');
      return;
    }
    if (placement.dateKey === targetDateKey && Number(placement.startMinutes) === Number(targetMinutes)) return;
    recordScheduleUndo(schedule, `move ${placement.programTitle}`);
    placement.dateKey = targetDateKey;
    placement.startMinutes = targetMinutes;
    placement.endMinutes = targetMinutes + (slotCount * constants.DEFAULT_SLOT_MINUTES);
    placement.startSlotKey = `${targetDateKey}|${targetMinutes}`;
    if (breakModeSourceValue(placement) === 'default') {
      placement.breakMode = defaultBreakModeForMinutes(targetMinutes);
      placement.liveBreakFlag = placement.breakMode === BREAK_MODES.LIVE;
      if (!placement.liveBreakFlag) placement.liveBreakNotes = '';
    }
    await persistSchedules(schedule);
    renderScheduleGrid();
    setNotice(`Moved ${placement.programTitle} to ${slotLabel(targetDateKey, targetMinutes)}. ${state.scheduleSyncMessage}`);
  }

  function copySelectedPlacement(closeAfter = true) {
    const schedule = getActiveSchedule();
    const slot = state.selectedScheduleSlot;
    const target = schedule && slot ? findPlacementForSlot(schedule, slot.key) : null;
    if (!target) {
      showScheduleModalWarning('There is no scheduled program in this slot to copy.', 'warn');
      return false;
    }
    copyPlacementToClipboard(target);
    renderProgramPicker();
    showScheduleModalWarning(`Copied ${target.programTitle}.`, 'ok');
    setNotice(`Copied ${target.programTitle}.`);
    if (closeAfter) closeScheduleModal();
    return true;
  }

  async function pasteClipboardToSelectedSlot(closeAfter = true) {
    if (!canScheduleEdit()) { showScheduleModalWarning('Viewer mode. Sign in as admin to paste scheduled programs.', 'bad'); return false; }
    const clip = state.scheduleClipboard;
    const slot = state.selectedScheduleSlot;
    const schedule = getActiveSchedule();
    if (!(clip?.programId || clip?.isPlaceholder || clip?.isRegular) || !slot || !schedule) {
      showScheduleModalWarning('Nothing is copied yet.', 'warn');
      return false;
    }
    const placeholder = Boolean(clip.isPlaceholder);
    const regular = Boolean(clip.isRegular || clip.placementType === 'regular');
    const row = (placeholder || regular) ? null : getProgramRowById(clip.programId);
    if (!placeholder && !regular && !row) {
      showScheduleModalWarning('The copied title could not be found in the current database.', 'bad');
      return false;
    }
    if (!placeholder && !regular) {
      const rightsCheck = rightsCheckForDate(row, slot.dateKey);
      if (!rightsCheck.ok) {
        showScheduleModalWarning(rightsCheck.reason, 'bad');
        return false;
      }
    }
    const existing = findPlacementForSlot(schedule, slot.key);
    if (existing) {
      showScheduleModalWarning(`That slot already contains ${existing.programTitle}. Paste will not replace it. Remove the scheduled block first (open it and choose Remove from schedule, or use Admin right-click → Delete scheduled block).`, 'bad');
      return false;
    }
    const lengthMinutes = (placeholder || regular)
      ? placeholderLengthMinutes(clip.lengthMinutes)
      : Number(derive.runtimeMinutes(row) || clip.lengthMinutes || 30);
    const slotCount = Math.max(1, Math.ceil(Number(lengthMinutes) / constants.DEFAULT_SLOT_MINUTES));
    const endMinutes = slot.minutes + (slotCount * constants.DEFAULT_SLOT_MINUTES);
    const conflict=findPlacementOverlap(schedule,slot.dateKey,slot.minutes,endMinutes);
    if (conflict) { showScheduleModalWarning('The copied program would overlap '+conflict.programTitle+'.','bad'); return false; }
    const copiedMode = normalizeBreakMode(clip.breakMode) || (clip.liveBreakFlag ? BREAK_MODES.LIVE : '');
    const copiedModeSource = utils.normalizeText(clip.breakModeSource || '');
    const pastedIsNonPledge = Boolean(regular || (!placeholder && (clip.isNonPledge || row?.__external_source_name)));
    const pastedMode = (placeholder || pastedIsNonPledge)
      ? ''
      : (copiedMode && copiedModeSource && copiedModeSource !== 'default'
        ? copiedMode
        : defaultBreakModeForMinutes(slot.minutes));
    const pastedModeSource = (placeholder || pastedIsNonPledge) ? '' : (copiedMode && copiedModeSource && copiedModeSource !== 'default' ? copiedModeSource : 'default');
    const pastedTitle = placeholder
      ? (clip.placeholderTitle || clip.programTitle || 'Placeholder')
      : regular
        ? (clip.programTitle || 'Regular program')
        : derive.title(row);
    recordScheduleUndo(schedule, `paste ${pastedTitle}`);
    schedule.placements.push({
      id: utils.makeId(placeholder ? 'placeholder' : (regular ? 'regular' : 'placement')),
      programId: (placeholder || regular) ? '' : derive.programId(row),
      programTitle: pastedTitle,
      placeholderTitle: placeholder ? pastedTitle : '',
      placementType: placeholder ? 'placeholder' : (regular ? 'regular' : ''),
      isPlaceholder: placeholder,
      scheduleNote: utils.normalizeText(clip.scheduleNote || ''),
      dateKey: slot.dateKey,
      startMinutes: slot.minutes,
      endMinutes,
      startSlotKey: slot.key,
      lengthMinutes,
      breakMode: pastedMode,
      breakModeSource: pastedModeSource,
      liveBreakFlag: pastedMode === BREAK_MODES.LIVE,
      liveBreakNotes: pastedMode === BREAK_MODES.LIVE ? (clip.liveBreakNotes || '') : '',
      isNonPledge: pastedIsNonPledge,
      sourceName: (placeholder || regular) ? '' : (clip.sourceName || row?.__external_source_name || ''),
      sourceLabel: regular ? 'Regular schedule' : (placeholder ? '' : (clip.sourceLabel || row?.__external_source_label || '')),
      breakInfoComplete: false,
      transferredToStation: false
    });
    await persistSchedules(schedule);
    renderScheduleGrid();
    renderProgramPicker();
    showScheduleModalWarning(`Pasted ${pastedTitle} into ${slotLabel(slot.dateKey, slot.minutes)}.`, 'ok');
    setNotice(`Pasted ${pastedTitle} into ${slotLabel(slot.dateKey, slot.minutes)}. ${state.scheduleSyncMessage}`);
    if (closeAfter) closeScheduleModal();
    return true;
  }

  async function openPlacementDetailFromContext(slot, editMode = true) {
    const schedule = getActiveSchedule();
    const placement = schedule && slot ? findPlacementForSlot(schedule, slot.key) : null;
    if (!placement || placement.isNonPledge || isPlaceholderPlacement(placement)) return false;
    await App.detailUi.loadProgramDetail(placement.programId, { preserveMode: editMode && canScheduleEdit() });
    if (editMode && canScheduleEdit()) App.detailUi.setDetailMode('edit');
    return true;
  }

  async function deletePlacementFromContext(slot) {
    if (!canScheduleEdit()) return false;
    const schedule = getActiveSchedule();
    const target = schedule && slot ? findPlacementForSlot(schedule, slot.key) : null;
    if (!schedule || !target) return false;
    recordScheduleUndo(schedule, `remove ${target.programTitle}`);
    schedule.placements = schedule.placements.filter((item) => item.id !== target.id);
    await persistSchedules(schedule);
    renderScheduleGrid();
    setNotice(`Removed ${target.programTitle} from ${slotLabel(target.dateKey, target.startMinutes)}.`);
    return true;
  }

  function scheduleSlotPayloadFromElement(target) {
    if (!target) return null;
    const placementEl = target.closest('[data-placement-id]');
    if (placementEl) {
      return {
        key: `${placementEl.dataset.dateKey}|${placementEl.dataset.minutes}`,
        dateKey: placementEl.dataset.dateKey,
        minutes: Number(placementEl.dataset.minutes || 0)
      };
    }
    const slotEl = target.closest('[data-slot-key]');
    if (!slotEl) return null;
    return {
      key: slotEl.dataset.slotKey,
      dateKey: slotEl.dataset.dateKey,
      minutes: Number(slotEl.dataset.minutes || 0)
    };
  }

  function ensureScheduleContextMenu() {
    let menu = document.getElementById('schedule-context-menu');
    if (menu) return menu;
    menu = document.createElement('div');
    menu.id = 'schedule-context-menu';
    menu.className = 'schedule-context-menu hidden';
    menu.innerHTML = [
      '<button type="button" data-action="fundraising-window">Add fundraising window…</button>',
      '<button type="button" data-action="placeholder">Add / edit placeholder…</button>',
      '<button type="button" data-action="regular">Add / edit regular program…</button>',
      '<button type="button" data-action="copy">Copy block</button>',
      '<button type="button" data-action="paste">Paste copied block here</button>',
      '<button type="button" data-action="detail">Open details / edit</button>',
      '<button type="button" class="destructive" data-action="delete">Delete scheduled block</button>'
    ].join('');
    document.body.appendChild(menu);
    menu.addEventListener('click', (event) => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      const action = button.dataset.action;
      const slot = state.scheduleContextSlot;
      hideScheduleContextMenu();
      if (!slot) return;
      state.selectedScheduleSlot = slot;
      if (action === 'fundraising-window') openScheduleModal(slot);
      if (action === 'placeholder') openScheduleModal(slot);
      if (action === 'regular') openScheduleModal(slot);
      if (action === 'copy') copySelectedPlacement(false);
      if (action === 'paste') void pasteClipboardToSelectedSlot(false);
      if (action === 'detail') void openPlacementDetailFromContext(slot, true);
      if (action === 'delete') void deletePlacementFromContext(slot);
    });
    return menu;
  }

  function hideScheduleContextMenu() {
    const menu = document.getElementById('schedule-context-menu');
    if (!menu) return;
    menu.classList.add('hidden');
    menu.style.left = '-9999px';
    menu.style.top = '-9999px';
  }

  function showScheduleContextMenu(event, target) {
    if (!canScheduleEdit()) return;
    const slot = scheduleSlotPayloadFromElement(target);
    if (!slot) return;
    event.preventDefault();
    state.scheduleContextSlot = slot;
    state.selectedScheduleSlot = slot;
    const schedule = getActiveSchedule();
    const placement = schedule && slot ? findPlacementForSlot(schedule, slot.key) : null;
    const fundraisingWindow = schedule && slot ? fundraisingWindowForSlot(schedule, slot.key) : null;
    const menu = ensureScheduleContextMenu();
    const fundraisingWindowButton = menu.querySelector('[data-action="fundraising-window"]');
    const placeholderButton = menu.querySelector('[data-action="placeholder"]');
    const regularButton = menu.querySelector('[data-action="regular"]');
    const copyButton = menu.querySelector('[data-action="copy"]');
    const pasteButton = menu.querySelector('[data-action="paste"]');
    const detailButton = menu.querySelector('[data-action="detail"]');
    const deleteButton = menu.querySelector('[data-action="delete"]');
    const isPlaceholder = isPlaceholderPlacement(placement);
    const isRegular = isRegularSchedulePlacement(placement);
    if (fundraisingWindowButton) fundraisingWindowButton.textContent = fundraisingWindow ? 'Edit fundraising window…' : 'Add fundraising window…';
    if (placeholderButton) placeholderButton.textContent = isPlaceholder ? 'Edit / match placeholder…' : 'Add placeholder…';
    if (regularButton) regularButton.textContent = isRegular ? 'Edit regular / no-pledge block…' : 'Add regular / no-pledge block…';
    if (copyButton) copyButton.disabled = !placement;
    if (pasteButton) pasteButton.disabled = !hasScheduleClipboard();
    if (detailButton) detailButton.disabled = !placement || Boolean(placement?.isNonPledge) || isPlaceholder;
    if (deleteButton) deleteButton.disabled = !placement;
    menu.classList.remove('hidden');
    menu.style.left = `${event.pageX}px`;
    menu.style.top = `${event.pageY}px`;
  }

  function scheduleExportTextLines(value = '') {
    const text = utils.normalizeText(value);
    if (!text) return ['—'];
    const lines = text
      .replace(/\r/g, '')
      .split(/\n+/)
      .map((line) => utils.normalizeText(line))
      .filter(Boolean);
    return lines.length ? lines : [text];
  }

  function scheduleExportMultilineHtml(value = '') {
    return scheduleExportTextLines(value)
      .map((line) => `<div>${utils.escapeHtml(line)}</div>`)
      .join('');
  }

  function scheduleExportPremiumHtml(value = '') {
    return premiumLines(value)
      .map((line) => `<div>${utils.escapeHtml(line)}</div>`)
      .join('');
  }

  function scheduleExportTimingHtml(timings = []) {
    const rows = timingRowsWithCutTimes(timings);
    if (!rows.length) {
      return '<div class="export-muted">No break timing rows are available yet.</div>';
    }
    return `
      <table class="export-timing-table">
        <thead>
          <tr>
            <th>Act</th>
            <th>Program</th>
            <th>Break <span class="export-muted">(cut time)</span></th>
            <th>Local Cut In <span class="export-muted">(cut time)</span></th>
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((entry) => `
            <tr>
              <td>${utils.escapeHtml(entry.label || 'Act')}</td>
              <td>${Number.isFinite(entry.programSeconds) ? utils.escapeHtml(utils.formatSeconds(entry.programSeconds)) : '—'}</td>
              <td>${Number.isFinite(entry.breakSeconds) ? `${utils.escapeHtml(utils.formatSeconds(entry.breakSeconds))}${Number.isFinite(entry.breakCutTimeSeconds) ? ` <span class="export-cut-time">(${utils.escapeHtml(utils.formatSeconds(entry.breakCutTimeSeconds))})</span>` : ''}` : '<span class="export-warning-inline">TBD</span>'}</td>
              <td>${Number.isFinite(entry.localCutInSeconds) ? `${utils.escapeHtml(utils.formatSeconds(entry.localCutInSeconds))}${Number.isFinite(entry.localCutInCutTimeSeconds) ? ` <span class="export-cut-time">(${utils.escapeHtml(utils.formatSeconds(entry.localCutInCutTimeSeconds))})</span>` : ''}` : '—'}</td>
              <td>${entry.note ? utils.escapeHtml(entry.note) : '—'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  function scheduleExportProgramHtml(item = {}) {
    const detailKey = scheduleDetailKeyForPlacement(item);
    const cache = detailKey ? state.scheduleDetailCache?.[detailKey] : null;
    const detail = cache?.detail || null;
    const placeholder = isPlaceholderPlacement(item);
    const regular = isRegularSchedulePlacement(item);
    const note = placementScheduleNote(item);
    const baseRow = (item.isNonPledge || placeholder) ? {} : (getProgramRowById(item.programId || '') || {});
    const displayRow = detail?.program ? utils.mergeRows(detail.program, baseRow) : baseRow;
    const runtime = (placeholder || regular) ? { label: `${placeholderLengthMinutes(item.lengthMinutes)} min` } : scheduledRuntimeInfo(displayRow, cache, item.lengthMinutes);
    const markerBits = [];
    if (placeholder) markerBits.push('placeholder');
    if (regular) markerBits.push('regular schedule · not for pledge');
    else if (item.isNonPledge) markerBits.push('non-pledge marker');
    const exportBreakMode = canonicalScheduleBreakMode(item);
    if (exportBreakMode) markerBits.push(breakModeLabel(exportBreakMode));
    if (item.breakInfoComplete) markerBits.push('break info');
    if (item.transferredToStation) markerBits.push('schd');
    const nola = (item.isNonPledge || placeholder) ? '' : derive.nola(displayRow);
    const topic = (item.isNonPledge || placeholder) ? '' : derive.topicPrimary(displayRow);
    const distributor = (item.isNonPledge || placeholder) ? '' : derive.distributor(displayRow);
    const description = placeholder
      ? [note, 'Temporary placeholder. Swap this block for the real program when ready.'].filter(Boolean).join(' · ')
      : regular
        ? [note, 'Regular schedule block. No pledge breaks planned.'].filter(Boolean).join(' · ')
        : (item.isNonPledge ? note : derive.description(displayRow));
    const premiums = (item.isNonPledge || placeholder) ? '' : derive.premiumSummary(displayRow);
    const metaBits = [
      runtime?.label || (Number.isFinite(Number(item.lengthMinutes)) ? `${item.lengthMinutes} min` : ''),
      nola,
      topic,
      distributor,
      markerBits.join(' · ')
    ].map((part) => utils.normalizeText(part)).filter(Boolean);

    let timingHtml = '';
    if (!item.isNonPledge && !placeholder && item.programId) {
      if (cache?.loaded && !cache?.error) {
        timingHtml = `
          <div class="export-subsection-title">Break detail</div>
          ${scheduleExportTimingHtml(cache.detail?.timings || [])}
        `;
      } else if (cache?.error) {
        timingHtml = `<div class="export-muted">Break timing detail could not load: ${utils.escapeHtml(cache.error.message || 'load failed')}</div>`;
      } else {
        timingHtml = '<div class="export-muted">Break timing detail did not finish loading before export.</div>';
      }
    }

    return `
      <article class="export-program">
        <div class="export-program-heading">
          <span class="export-program-time">${utils.escapeHtml(utils.minutesToLabel(item.startMinutes))}</span>
          <span class="export-program-title">${utils.escapeHtml(item.programTitle || derive.title(displayRow) || 'Untitled program')}</span>
        </div>
        ${metaBits.length ? `<div class="export-program-meta">${utils.escapeHtml(metaBits.join(' · '))}</div>` : ''}
        <div class="export-program-body">
          <div class="export-field">
            <div class="export-field-label">Distributor</div>
            <div class="export-field-value">${utils.escapeHtml(distributor || '—')}</div>
          </div>
          <div class="export-field">
            <div class="export-field-label">Description</div>
            <div class="export-field-value">${scheduleExportMultilineHtml(description)}</div>
          </div>
          <div class="export-field">
            <div class="export-field-label">Premiums</div>
            <div class="export-field-value">${scheduleExportPremiumHtml(premiums)}</div>
          </div>
          ${timingHtml}
        </div>
      </article>
    `;
  }

  function scheduleExportDocumentHtml(schedule = {}, rows = []) {
    const byDay = new Map();
    rows.forEach((item) => {
      if (!byDay.has(item.dateKey)) byDay.set(item.dateKey, []);
      byDay.get(item.dateKey).push(item);
    });
    const daySections = [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dateKey, items]) => `
        <section class="export-day">
          <h2>${utils.escapeHtml(formatScheduleDay(dateKey))}</h2>
          ${items.sort((a, b) => Number(a.startMinutes || 0) - Number(b.startMinutes || 0)).map(scheduleExportProgramHtml).join('')}
        </section>
      `).join('');
    const generatedAt = new Date().toLocaleString();
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${utils.escapeHtml(schedule.title || 'Pledge Schedule')}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #ffffff;
      color: #111111;
      font-family: Aptos, "Segoe UI", Arial, Helvetica, sans-serif;
      font-size: 15px;
      line-height: 1.45;
    }
    .export-page {
      max-width: 980px;
      margin: 0 auto;
      padding: 44px 52px 64px;
      background: #ffffff;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 32px;
      line-height: 1.12;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: #000000;
    }
    .export-subtitle {
      margin: 0 0 34px;
      color: #444444;
      font-size: 14px;
    }
    .export-day {
      margin-top: 42px;
      padding-top: 20px;
      border-top: 2px solid #111111;
      page-break-inside: avoid;
    }
    .export-day:first-of-type { margin-top: 28px; }
    h2 {
      margin: 0 0 18px;
      font-size: 22px;
      font-weight: 800;
      color: #000000;
    }
    .export-program {
      margin: 0 0 20px;
      padding: 0 0 16px;
      border-bottom: 1px solid #dddddd;
      page-break-inside: avoid;
    }
    .export-program:last-child { border-bottom: 0; }
    .export-program-heading {
      font-weight: 800;
      color: #000000;
      font-size: 16px;
      margin-bottom: 3px;
    }
    .export-program-time {
      display: inline-block;
      min-width: 86px;
      font-weight: 800;
    }
    .export-program-title {
      font-weight: 800;
      font-style: italic;
    }
    .export-program-meta {
      margin-left: 86px;
      color: #444444;
      font-size: 13px;
      margin-bottom: 9px;
    }
    .export-program-body {
      margin-left: 86px;
      padding-left: 18px;
      border-left: 3px solid #e4e4e4;
    }
    .export-field { margin: 8px 0 10px; }
    .export-field-label,
    .export-subsection-title {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.055em;
      font-weight: 800;
      color: #000000;
      margin-bottom: 3px;
    }
    .export-field-value { color: #111111; }
    .export-warning {
      display: inline-block;
      margin: 10px 0 8px;
      padding: 4px 8px;
      border: 2px solid #000000;
      font-weight: 900;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #000000;
      background: #ffffff;
    }
    .export-warning-inline {
      font-weight: 900;
      text-transform: uppercase;
      color: #000000;
    }
    .export-cut-time {
      font-weight: 800;
      color: #222222;
      white-space: nowrap;
    }
    .export-muted { color: #555555; font-size: 13px; }
    .export-timing-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 7px;
      font-size: 13px;
    }
    .export-timing-table th,
    .export-timing-table td {
      padding: 6px 8px;
      border-bottom: 1px solid #dddddd;
      text-align: left;
      vertical-align: top;
    }
    .export-timing-table th {
      font-weight: 800;
      color: #000000;
      background: #f6f6f6;
    }
    @media print {
      body { font-size: 12pt; }
      .export-page { max-width: none; padding: 0.45in; }
      .export-day { break-inside: avoid; }
      .export-program { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <main class="export-page">
    <h1>${utils.escapeHtml(schedule.title || 'Pledge Schedule')}</h1>
    <div class="export-subtitle">${utils.escapeHtml(utils.formatDate(schedule.startDate))} – ${utils.escapeHtml(utils.formatDate(schedule.endDate))} · Exported ${utils.escapeHtml(generatedAt)}</div>
    ${daySections || '<p>No scheduled programs found.</p>'}
  </main>
</body>
</html>`;
  }

  function scheduleExportFallbackDownload(html = '', schedule = {}) {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(schedule.title || 'fundraiser').replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'fundraiser'}-daily-rundown.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  function scheduleExportWriteTab(tab, html = '') {
    if (!tab || tab.closed) return false;
    try {
      tab.document.open();
      tab.document.write(html);
      tab.document.close();
      try { tab.focus(); } catch {}
      return true;
    } catch (error) {
      console.warn('Could not write daily rundown tab:', error);
      return false;
    }
  }

  function scheduleExportStatusHtml(message = 'Building daily rundown…') {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Daily Rundown</title><style>body{font-family:Aptos,"Segoe UI",Arial,sans-serif;margin:40px;color:#111;background:#fff;}h1{font-size:26px;margin:0 0 10px;}p{font-size:15px;}</style></head><body><h1>Daily Rundown</h1><p>${utils.escapeHtml(message)}</p></body></html>`;
  }

  async function exportScheduleView() {
    let previewTab = null;
    try {
      previewTab = window.open('', '_blank');
      if (previewTab) scheduleExportWriteTab(previewTab, scheduleExportStatusHtml('Building daily rundown…'));
    } catch (error) {
      previewTab = null;
    }

    try {
      if (!state.schedulingReady) await ensureReady();
      const schedule = getActiveSchedule();
      if (!schedule) {
        const message = 'No fundraiser is loaded yet. Open or create a fundraiser first.';
        if (!scheduleExportWriteTab(previewTab, scheduleExportStatusHtml(message))) alert(message);
        return;
      }
      const rows = annotatePlacements(schedule);
      await ensureScheduleExportDetails(rows);
      const html = scheduleExportDocumentHtml(schedule, rows);
      if (!scheduleExportWriteTab(previewTab, html)) scheduleExportFallbackDownload(html, schedule);
    } catch (error) {
      console.error(error);
      const message = error?.message || 'Daily rundown export failed.';
      if (!scheduleExportWriteTab(previewTab, scheduleExportStatusHtml(message))) alert(message);
    }
  }


  function schedulePrintDayLabel(dateKey = '') {
    const date = new Date(`${dateKey}T00:00:00`);
    if (Number.isNaN(date.getTime())) return dateKey;
    return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function schedulePrintCalendarSlotHeight(slotCount = 1) {
    if (slotCount <= 24) return 22;
    if (slotCount <= 30) return 18;
    if (slotCount <= 36) return 15;
    if (slotCount <= 44) return 13;
    if (slotCount <= 48) return 11;
    return 10;
  }

  function schedulePrintCalendarFundraisingWindowHtml(window = {}, pageDays = [], visibleStartMin = 0, visibleEndMin = 1440) {
    const dayIndex = pageDays.indexOf(window.displayDateKey);
    if (dayIndex < 0) return '';
    const windowStart = Number(window.displayStartMinutes || 0);
    const windowEnd = Number(window.displayEndMinutes || windowStart + constants.DEFAULT_SLOT_MINUTES);
    if (windowEnd <= visibleStartMin || windowStart >= visibleEndMin) return '';
    const clippedStart = Math.max(visibleStartMin, windowStart);
    const clippedEnd = Math.min(visibleEndMin, windowEnd);
    const rowStart = Math.floor((clippedStart - visibleStartMin) / constants.DEFAULT_SLOT_MINUTES) + 2;
    const rowSpan = Math.max(1, Math.ceil((clippedEnd - clippedStart) / constants.DEFAULT_SLOT_MINUTES));
    const label = `Fundraising window · ${fundraisingWindowPriorityLabel(window.priority)}`;
    return `<div class="print-fundraising-window print-fundraising-window-${utils.escapeHtml(normalizeFundraisingWindowPriority(window.priority))}" style="grid-column:${dayIndex + 2};grid-row:${rowStart} / span ${rowSpan};">
      <span>${utils.escapeHtml(label)}</span>
    </div>`;
  }

  function schedulePrintCalendarPlacementHtml(placement = {}, pageDays = [], visibleStartMin = 0, visibleEndMin = 1440) {
    const dayIndex = pageDays.indexOf(placement.displayDateKey);
    if (dayIndex < 0) return '';
    const placementStart = Number(placement.displayStartMinutes || 0);
    const placementEnd = Number(placement.displayEndMinutes || placementStart + constants.DEFAULT_SLOT_MINUTES);
    if (placementEnd <= visibleStartMin || placementStart >= visibleEndMin) return '';
    const clippedStart = Math.max(visibleStartMin, placementStart);
    const clippedEnd = Math.min(visibleEndMin, placementEnd);
    const rowStart = Math.floor((clippedStart - visibleStartMin) / constants.DEFAULT_SLOT_MINUTES) + 2;
    const rowSpan = Math.max(1, Math.ceil((clippedEnd - clippedStart) / constants.DEFAULT_SLOT_MINUTES));
    const isPlaceholder = isPlaceholderPlacement(placement);
    const title = isPlaceholder ? placeholderTitle(placement) : (placement.programTitle || 'Untitled program');
    const meta = [];
    meta.push(`${Math.max(1, Math.round(Number(placement.lengthMinutes || 0) || constants.DEFAULT_SLOT_MINUTES))} min`);
    if (isPlaceholder) meta.push('placeholder');
    if (placement.isNonPledge) meta.push('non-pledge');
    const printBreakMode = (!isPlaceholder && !placement.isNonPledge) ? calendarPlacementBreakMode(getActiveSchedule(), placement) : '';
    if (printBreakMode) meta.push(breakModeLabel(printBreakMode));
    if (placement.breakInfoComplete) meta.push('break info');
    if (placement.transferredToStation) meta.push('schd');
    if (placement.continuesFromPrevious) meta.unshift('continued');
    if (placement.continuesBeyondView) meta.push('continues');
    const classes = [
      'print-placement',
      isPlaceholder ? 'placeholder' : '',
      placement.isNonPledge ? 'non-pledge' : '',
      printBreakMode === BREAK_MODES.LIVE ? 'live-break' : '',
      printBreakMode ? `break-mode-${printBreakMode.replace(/_/g, '-')}` : '',
      rowSpan === 1 ? 'one-slot' : '',
      rowSpan === 2 ? 'two-slot' : ''
    ].filter(Boolean).join(' ');
    return `<div class="${classes}" style="grid-column:${dayIndex + 2};grid-row:${rowStart} / span ${rowSpan};">
      <div class="print-placement-title">${utils.escapeHtml(title)}</div>
      <div class="print-placement-meta">${utils.escapeHtml(meta.join(' · '))}</div>
    </div>`;
  }

  function schedulePrintCalendarPageHtml({ schedule = {}, pageDays = [], placements = [], fundraisingWindows = [], visibleStartMin = 0, visibleEndMin = 1440, pageNumber = 1, totalPages = 1 } = {}) {
    const times = [];
    for (let minutes = visibleStartMin; minutes < visibleEndMin; minutes += constants.DEFAULT_SLOT_MINUTES) times.push(minutes);
    const slotCount = times.length;
    const slotHeight = schedulePrintCalendarSlotHeight(slotCount);
    const gridColumns = `0.72in repeat(${Math.max(1, pageDays.length)}, minmax(0, 1fr))`;
    const gridRows = `0.48in repeat(${Math.max(1, slotCount)}, ${slotHeight}px)`;
    const cells = [];
    cells.push('<div class="print-corner" style="grid-column:1;grid-row:1;"></div>');
    pageDays.forEach((dateKey, index) => {
      cells.push(`<div class="print-day-head ${isWeekendDateKey(dateKey) ? 'weekend' : ''}" style="grid-column:${index + 2};grid-row:1;">${utils.escapeHtml(schedulePrintDayLabel(dateKey))}</div>`);
    });
    times.forEach((minutes, timeIndex) => {
      const normalizedMinutes = ((minutes % 1440) + 1440) % 1440;
      const row = timeIndex + 2;
      const isHour = normalizedMinutes % 60 === 0;
      cells.push(`<div class="print-time-label ${isHour ? 'hour' : ''}" style="grid-column:1;grid-row:${row};">${utils.escapeHtml((minutes<0?'Prev ':minutes>=1440?'Next ':'')+scheduleCalendarClock(minutes))}</div>`);
      pageDays.forEach((dateKey, dayIndex) => {
        cells.push(`<div class="print-slot ${isHour ? 'hour' : ''} ${isWeekendDateKey(dateKey) ? 'weekend' : ''}" style="grid-column:${dayIndex + 2};grid-row:${row};"></div>`);
      });
    });
    const fundraisingWindowHtml = fundraisingWindows
      .map((window) => schedulePrintCalendarFundraisingWindowHtml(window, pageDays, visibleStartMin, visibleEndMin))
      .filter(Boolean)
      .join('');
    const placementHtml = placements
      .map((placement) => schedulePrintCalendarPlacementHtml(placement, pageDays, visibleStartMin, visibleEndMin))
      .filter(Boolean)
      .join('');
    const pageRange = pageDays.length
      ? `${utils.formatDate(pageDays[0])} – ${utils.formatDate(pageDays[pageDays.length - 1])}`
      : '';
    return `<section class="calendar-page">
      <header class="calendar-page-head">
        <div>
          <h1>${utils.escapeHtml(schedule.title || 'Pledge Schedule')}</h1>
          <div class="calendar-page-subtitle">${utils.escapeHtml(pageRange)} · ${utils.escapeHtml((visibleStartMin<0?'Prev ':'')+scheduleCalendarClock(visibleStartMin))} – ${utils.escapeHtml((visibleEndMin>1440?'Next ':'')+scheduleCalendarClock(visibleEndMin - constants.DEFAULT_SLOT_MINUTES))}</div>
        </div>
        <div class="calendar-page-number">Page ${pageNumber} of ${totalPages}</div>
      </header>
      <div class="print-calendar-grid" style="grid-template-columns:${gridColumns};grid-template-rows:${gridRows};">${cells.join('')}${fundraisingWindowHtml}${placementHtml}</div>
    </section>`;
  }

  function schedulePrintCalendarDocumentHtml(schedule = {}) {
    const dayKeys = visibleDateKeys(schedule);
    const windowConfig = getScheduleWindow(state.scheduleView);
    const visibleStartMin = windowConfig.startMinutes;
    const visibleEndMin = windowConfig.endMinutes;
    const placements = annotatePlacements(schedule).flatMap((placement) => toDisplayPlacement(placement, visibleStartMin, visibleEndMin));
    const fundraisingWindows = normalizedFundraisingWindows(schedule).flatMap((window) => toDisplayFundraisingWindow(window, visibleStartMin, visibleEndMin));
    const daysPerPage = dayKeys.length <= 9 ? Math.max(1, dayKeys.length) : 7;
    const pages = [];
    for (let index = 0; index < dayKeys.length; index += daysPerPage) pages.push(dayKeys.slice(index, index + daysPerPage));
    if (!pages.length) pages.push([]);
    const pageHtml = pages.map((pageDays, index) => schedulePrintCalendarPageHtml({
      schedule,
      pageDays,
      placements,
      fundraisingWindows,
      visibleStartMin,
      visibleEndMin,
      pageNumber: index + 1,
      totalPages: pages.length
    })).join('');
    const generatedAt = new Date().toLocaleString();
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${utils.escapeHtml(schedule.title || 'Pledge Schedule')} — Print Calendar</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    @page { size: landscape; margin: 0.28in; }
    body {
      margin: 0;
      background: #eef3f7;
      color: #10283e;
      font-family: Aptos, "Segoe UI", Arial, Helvetica, sans-serif;
    }
    .preview-toolbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 12px 18px;
      background: #ffffff;
      border-bottom: 1px solid #cad7e0;
      box-shadow: 0 4px 14px rgba(17,43,66,.12);
    }
    .preview-toolbar button {
      border: 0;
      border-radius: 999px;
      padding: 10px 18px;
      background: #0f4f7d;
      color: #ffffff;
      font: inherit;
      font-weight: 800;
      cursor: pointer;
    }
    .preview-toolbar span { color: #52697c; font-size: 13px; }
    .print-document { padding: 18px; }
    .calendar-page {
      width: 100%;
      max-width: 13.2in;
      margin: 0 auto 18px;
      padding: 0.20in;
      background: #ffffff;
      box-shadow: 0 8px 28px rgba(17,43,66,.16);
      break-after: page;
      page-break-after: always;
    }
    .calendar-page:last-child { break-after: auto; page-break-after: auto; }
    .calendar-page-head {
      min-height: 0.55in;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 18px;
      margin-bottom: 8px;
    }
    h1 { margin: 0 0 3px; font-size: 20px; line-height: 1.05; color: #0b385c; }
    .calendar-page-subtitle { font-size: 10px; color: #506779; }
    .calendar-page-number { font-size: 9px; color: #687d8d; white-space: nowrap; }
    .print-calendar-grid {
      display: grid;
      position: relative;
      border-top: 1px solid #9cb2c2;
      border-left: 1px solid #9cb2c2;
      overflow: hidden;
    }
    .print-corner,
    .print-day-head,
    .print-time-label,
    .print-slot {
      min-width: 0;
      border-right: 1px solid #bdcbd5;
      border-bottom: 1px solid #d6e0e7;
    }
    .print-corner { background: #e5eef5; }
    .print-day-head {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 3px 4px;
      background: #dceaf5;
      color: #07375d;
      font-size: 9px;
      font-weight: 900;
      text-align: center;
    }
    .print-day-head.weekend { background: #e7f0f7; }
    .print-time-label {
      display: flex;
      align-items: flex-start;
      justify-content: flex-end;
      padding: 1px 4px 0 2px;
      background: #f4f8fb;
      color: #344e63;
      font-size: 7px;
      font-weight: 750;
      white-space: nowrap;
    }
    .print-time-label.hour { color: #0b385c; font-weight: 900; }
    .print-slot { background: #ffffff; }
    .print-slot.weekend { background: #f8fbfd; }
    .print-slot.hour { border-top: 1px solid #9fb3c2; }
    .print-fundraising-window {
      z-index: 3;
      min-width: 0;
      margin: 1px;
      padding: 2px 3px;
      border: 1.5px dashed #4a8f88;
      border-radius: 4px;
      background: rgba(225,245,241,.72);
      color: #245c56;
      font-size: 6px;
      font-weight: 900;
      line-height: 1.05;
      print-color-adjust: exact;
      -webkit-print-color-adjust: exact;
    }
    .print-fundraising-window-prefer { border-color: #347d9b; background: rgba(226,241,248,.72); color: #24566b; }
    .print-fundraising-window-commit { border-color: #7259a3; background: rgba(238,232,249,.72); color: #544078; }
    .print-fundraising-window span { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .print-placement {
      z-index: 5;
      min-width: 0;
      margin: 1px;
      padding: 3px 4px;
      overflow: hidden;
      border: 1.5px solid #1d5e8e;
      border-radius: 4px;
      background: #dcebf7;
      color: #082e4b;
      font-size: 7.5px;
      line-height: 1.08;
      print-color-adjust: exact;
      -webkit-print-color-adjust: exact;
    }
    .print-placement.placeholder { background: #fff0b8; border-color: #b98300; color: #563c00; }
    .print-placement.non-pledge { background: #eceff1; border-color: #687783; color: #26343e; }
    .print-placement.live-break { box-shadow: inset 3px 0 0 #b3261e; }
    .print-placement.transferred { box-shadow: inset 0 0 0 1px #2b7c43; }
    .print-placement.live-break.transferred { box-shadow: inset 3px 0 0 #b3261e, inset 0 0 0 1px #2b7c43; }
    .print-placement-title { font-weight: 900; overflow-wrap: anywhere; }
    .print-placement-meta { margin-top: 2px; font-size: 6.5px; opacity: .82; overflow-wrap: anywhere; }
    .print-placement.one-slot { padding-top: 1px; padding-bottom: 1px; }
    .print-placement.one-slot .print-placement-meta { display: none; }
    .print-placement.two-slot .print-placement-meta { margin-top: 1px; }
    .print-generated { padding: 0 18px 18px; color: #657989; font-size: 11px; text-align: center; }
    @media print {
      body { background: #ffffff; }
      .preview-toolbar, .print-generated { display: none !important; }
      .print-document { padding: 0; }
      .calendar-page {
        max-width: none;
        margin: 0;
        padding: 0;
        box-shadow: none;
      }
    }
  </style>
</head>
<body>
  <div class="preview-toolbar">
    <button type="button" onclick="window.print()">Print Calendar</button>
    <span>Landscape preview using the currently visible calendar hours. Drives longer than nine days are split into readable pages.</span>
  </div>
  <main class="print-document">${pageHtml}</main>
  <div class="print-generated">Generated ${utils.escapeHtml(generatedAt)}</div>
</body>
</html>`;
  }

  function schedulePrintCalendarStatusHtml(message = 'Building printable calendar…') {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Print Calendar</title><style>body{font-family:Aptos,"Segoe UI",Arial,sans-serif;margin:40px;color:#111;background:#fff;}h1{font-size:26px;margin:0 0 10px;}p{font-size:15px;}</style></head><body><h1>Print Calendar</h1><p>${utils.escapeHtml(message)}</p></body></html>`;
  }

  function schedulePrintCalendarFallbackDownload(html = '', schedule = {}) {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(schedule.title || 'fundraiser').replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'fundraiser'}-calendar-print.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  async function printScheduleCalendarView() {
    let previewTab = null;
    try {
      previewTab = window.open('', '_blank');
      if (previewTab) scheduleExportWriteTab(previewTab, schedulePrintCalendarStatusHtml('Building printable calendar…'));
    } catch (error) {
      previewTab = null;
    }

    try {
      if (!state.schedulingReady) await ensureReady();
      const schedule = getActiveSchedule();
      if (!schedule) {
        const message = 'No fundraiser is loaded yet. Open or create a fundraiser first.';
        if (!scheduleExportWriteTab(previewTab, schedulePrintCalendarStatusHtml(message))) alert(message);
        return;
      }
      const html = schedulePrintCalendarDocumentHtml(schedule);
      if (!scheduleExportWriteTab(previewTab, html)) schedulePrintCalendarFallbackDownload(html, schedule);
    } catch (error) {
      console.error(error);
      const message = error?.message || 'Printable calendar failed.';
      if (!scheduleExportWriteTab(previewTab, schedulePrintCalendarStatusHtml(message))) alert(message);
    }
  }


  function driveComparisonDateFromRow(row = {}) {
    return utils.normalizeText(row.air_date)
      || utils.normalizeText(row.drive_start_date)
      || utils.dateKeyFromDate(row.aired_at)
      || utils.dateKeyFromDate(row.created_at)
      || '';
  }

  function driveComparisonDateFromSchedule(schedule = {}) {
    return utils.normalizeText(schedule.startDate || schedule.createdAt || schedule.updatedAt || '');
  }

  function driveComparisonQuarter(dateKey = '') {
    const month = Number(String(dateKey || '').slice(5, 7));
    if (!Number.isFinite(month) || month < 1 || month > 12) return 0;
    return Math.floor((month - 1) / 3) + 1;
  }

  function driveComparisonYear(dateKey = '') {
    const year = Number(String(dateKey || '').slice(0, 4));
    return Number.isFinite(year) ? year : 0;
  }

  function driveComparisonDateInRange(dateKey = '', startKey = '', endKey = '') {
    if (!dateKey) return false;
    if (startKey && dateKey < startKey) return false;
    if (endKey && dateKey > endKey) return false;
    return true;
  }

  function driveComparisonRangesOverlap(startA = '', endA = '', startB = '', endB = '') {
    if (!(startA && endA)) return false;
    if (startB && endA < startB) return false;
    if (endB && startA > endB) return false;
    return true;
  }

  function driveComparisonDefaults(rows = []) {
    const importedDates = (Array.isArray(rows) ? rows : [])
      .map(driveComparisonDateFromRow)
      .filter(Boolean)
      .sort();
    const scheduleDates = (state.schedules || [])
      .flatMap((schedule) => [utils.normalizeText(schedule.startDate), utils.normalizeText(schedule.endDate)])
      .filter(Boolean)
      .sort();
    const allDates = [...importedDates, ...scheduleDates].filter(Boolean).sort();
    const today = localTodayKey();
    const active = getActiveSchedule();
    const activeQuarter = driveComparisonQuarter(active?.startDate) || driveComparisonQuarter(today) || 1;
    return {
      startDate: importedDates[0] || allDates[0] || today,
      endDate: allDates[allDates.length - 1] || today,
      quarter: String(activeQuarter)
    };
  }

  function driveComparisonSummaryForRows(rows = []) {
    const totals = summarizeImportedRows(rows || []);
    return {
      broadcast: Number(totals.importedBroadcastTotalDollars || 0) || 0,
      pledges: Number(totals.importedPledgesTotal || 0) || 0
    };
  }

  function driveComparisonBuildSeriesRows(rows = []) {
    const startKey = els.driveComparisonStartDate?.value || '';
    const endKey = els.driveComparisonEndDate?.value || '';
    const mode = els.driveComparisonMode?.value || 'annual';
    const quarter = Number(els.driveComparisonQuarter?.value || 0) || 0;
    const rowsArray = Array.isArray(rows) ? rows : [];
    const validSchedules = (state.schedules || [])
      .filter((schedule) => getScheduleDateSpanInfo(schedule).ok)
      .filter((schedule) => driveComparisonRangesOverlap(schedule.startDate, schedule.endDate, startKey, endKey));

    const buckets = new Map();
    const coveredRowHashes = new Set();

    const addBucket = (dateKey, values = {}, sourceLabel = '') => {
      if (!dateKey) return;
      if (mode === 'quarter' && driveComparisonQuarter(dateKey) !== quarter) return;
      const year = driveComparisonYear(dateKey);
      if (!year) return;
      const q = driveComparisonQuarter(dateKey);
      const key = mode === 'quarter' ? `${year}-Q${quarter}` : `${year}`;
      const label = mode === 'quarter' ? `${year} Q${quarter}` : `${year}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          key,
          label,
          year,
          quarter: q,
          broadcast: 0,
          online: 0,
          mail: 0,
          total: 0,
          pledges: 0,
          fundraiserCount: 0,
          importedRows: 0,
          sources: new Set()
        });
      }
      const bucket = buckets.get(key);
      bucket.broadcast += Number(values.broadcast || 0) || 0;
      bucket.online += Number(values.online || 0) || 0;
      bucket.mail += Number(values.mail || 0) || 0;
      bucket.pledges += Number(values.pledges || 0) || 0;
      bucket.total += Number(values.total || 0) || 0;
      bucket.fundraiserCount += Number(values.fundraiserCount || 0) || 0;
      bucket.importedRows += Number(values.importedRows || 0) || 0;
      if (sourceLabel) bucket.sources.add(sourceLabel);
    };

    validSchedules.forEach((schedule) => {
      const scheduleRows = importedRowsForSchedule(schedule, rowsArray)
        .filter((row) => driveComparisonDateInRange(driveComparisonDateFromRow(row), startKey, endKey));
      scheduleRows.forEach((row) => {
        const hash = utils.normalizeText(row.row_hash || row.id || '');
        if (hash) coveredRowHashes.add(hash);
      });
      const importSummary = driveComparisonSummaryForRows(scheduleRows);
      const online = Number(schedule.onlineDollars || 0) || 0;
      const mail = Number(schedule.mailDollars || 0) || 0;
      const broadcast = importSummary.broadcast > 0 ? importSummary.broadcast : scheduleBroadcastTotal(schedule);
      const total = broadcast + online + mail;
      addBucket(schedule.startDate, {
        broadcast,
        online,
        mail,
        total,
        pledges: importSummary.pledges || scheduleImportedPledgesTotal(schedule),
        fundraiserCount: 1,
        importedRows: scheduleRows.length
      }, schedule.title || 'Scheduled fundraiser');
    });

    const unscheduledByDrive = new Map();
    rowsArray.forEach((row) => {
      const hash = utils.normalizeText(row.row_hash || row.id || '');
      if (hash && coveredRowHashes.has(hash)) return;
      const dateKey = driveComparisonDateFromRow(row);
      if (!driveComparisonDateInRange(dateKey, startKey, endKey)) return;
      const groupStart = utils.normalizeText(row.drive_start_date) || dateKey;
      const groupEnd = utils.normalizeText(row.drive_end_date) || dateKey;
      const key = [groupStart, groupEnd, utils.normalizeText(row.fundraiser_label || row.source_file_name || '')].join('|');
      if (!unscheduledByDrive.has(key)) unscheduledByDrive.set(key, { startDate: groupStart, endDate: groupEnd, rows: [] });
      unscheduledByDrive.get(key).rows.push(row);
    });

    unscheduledByDrive.forEach((entry) => {
      const summary = driveComparisonSummaryForRows(entry.rows);
      addBucket(entry.startDate, {
        broadcast: summary.broadcast,
        online: 0,
        mail: 0,
        total: summary.broadcast,
        pledges: summary.pledges,
        fundraiserCount: 1,
        importedRows: entry.rows.length
      }, 'Imported-only fundraiser');
    });

    return [...buckets.values()]
      .map((bucket) => ({ ...bucket, sourceCount: bucket.sources.size }))
      .sort((a, b) => a.year - b.year || a.key.localeCompare(b.key));
  }

  function driveComparisonFormatCompactMoney(value = 0) {
    const num = Number(value || 0) || 0;
    if (Math.abs(num) >= 1000000) return `$${(num / 1000000).toFixed(1)}M`;
    if (Math.abs(num) >= 1000) return `$${Math.round(num / 1000)}K`;
    return utils.formatMoney(num);
  }

  function driveComparisonPointPath(points = []) {
    return points.map((point, index) => `${index ? 'L' : 'M'} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ');
  }

  function driveComparisonRenderChart(rows = []) {
    if (!els.driveComparisonChart || !els.driveComparisonTable) return;
    const mode = els.driveComparisonMode?.value || 'annual';
    const quarter = Number(els.driveComparisonQuarter?.value || 0) || 0;
    const chartView = els.driveComparisonChartView?.value === 'pledges' ? 'pledges' : 'dollars';
    if (els.driveComparisonQuarterWrap) els.driveComparisonQuarterWrap.classList.toggle('hidden', mode !== 'quarter');

    if (!rows.length) {
      els.driveComparisonChart.innerHTML = '<div class="drive-comparison-empty">No fundraiser totals match this date range yet.</div>';
      els.driveComparisonTable.innerHTML = '';
      if (els.driveComparisonSummary) els.driveComparisonSummary.textContent = 'No matching fundraiser data for this comparison.';
      return;
    }

    rows.forEach((row) => { row.total = row.broadcast + row.online + row.mail; });
    const dollarMax = Math.max(1, ...rows.flatMap((row) => [row.broadcast, row.online, row.mail, row.total]).map((value) => Number(value || 0) || 0));
    const pledgeMax = Math.max(1, ...rows.map((row) => Number(row.pledges || 0) || 0));
    const width = 840;
    const height = 310;
    const pad = { left: 64, right: 28, top: 30, bottom: 54 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;
    const xFor = (index) => rows.length === 1 ? pad.left + (innerW / 2) : pad.left + (innerW * index / (rows.length - 1));
    const yDollar = (value) => pad.top + innerH - ((Number(value || 0) || 0) / dollarMax * innerH);
    const yPledge = (value) => pad.top + innerH - ((Number(value || 0) || 0) / pledgeMax * innerH);
    const dollarSeries = [
      { key: 'broadcast', label: 'Broadcast $', color: '#0066ff', y: yDollar, value: (row) => row.broadcast, money: true },
      { key: 'online', label: 'Online $', color: '#00a651', y: yDollar, value: (row) => row.online, money: true },
      { key: 'mail', label: 'Mail $', color: '#ff8c00', y: yDollar, value: (row) => row.mail, money: true },
      { key: 'total', label: 'Total raised $', color: '#8a2be2', y: yDollar, value: (row) => row.total, money: true }
    ];
    const pledgeSeries = [
      { key: 'pledges', label: 'Pledges', color: '#e31b23', y: yPledge, value: (row) => row.pledges, money: false }
    ];
    const activeSeries = chartView === 'pledges' ? pledgeSeries : dollarSeries;
    const activeMax = chartView === 'pledges' ? pledgeMax : dollarMax;
    const activeFormat = chartView === 'pledges'
      ? (value) => utils.formatCount(Math.round(Number(value || 0) || 0))
      : (value) => driveComparisonFormatCompactMoney(value);
    const axisTitle = chartView === 'pledges' ? 'Pledges' : 'Dollars';

    const grid = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const y = pad.top + innerH - (ratio * innerH);
      const value = activeMax * ratio;
      return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" class="drive-comparison-grid-line"></line><text x="${pad.left - 10}" y="${y + 4}" text-anchor="end" class="drive-comparison-axis-label">${utils.escapeHtml(activeFormat(value))}</text>`;
    }).join('');
    const xLabels = rows.map((row, index) => {
      const x = xFor(index);
      return `<text x="${x}" y="${height - 24}" text-anchor="middle" class="drive-comparison-x-label">${utils.escapeHtml(row.label)}</text>`;
    }).join('');
    const seriesSvg = activeSeries.map((entry) => {
      const points = rows.map((row, index) => ({ row, x: xFor(index), y: entry.y(entry.value(row)), value: entry.value(row) }));
      const circles = points.map((point) => {
        const valueText = entry.money ? utils.formatMoney(point.value) : utils.formatCount(point.value);
        return `<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="3.2" fill="${entry.color}"><title>${utils.escapeHtml(`${entry.label} · ${point.row.label}: ${valueText}`)}</title></circle>`;
      }).join('');
      return `<path d="${driveComparisonPointPath(points)}" fill="none" stroke="${entry.color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path>${circles}`;
    }).join('');
    const legend = activeSeries.map((entry) => `<span class="drive-comparison-legend-item"><span style="background:${entry.color}"></span>${utils.escapeHtml(entry.label)}</span>`).join('');
    const note = chartView === 'pledges'
      ? 'Showing pledge counts only so the scale is readable.'
      : 'Showing dollars only; switch to Pledges only to see pledge-count trends clearly.';
    els.driveComparisonChart.innerHTML = `
      <div class="drive-comparison-legend-row">
        <div class="drive-comparison-legend">${legend}</div>
        <div class="drive-comparison-view-note">${utils.escapeHtml(note)}</div>
      </div>
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Drive comparison ${chartView === 'pledges' ? 'pledge count' : 'dollar'} line chart">
        <rect x="0" y="0" width="${width}" height="${height}" class="drive-comparison-chart-bg"></rect>
        ${grid}
        <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + innerH}" class="drive-comparison-axis-line"></line>
        <line x1="${pad.left}" y1="${pad.top + innerH}" x2="${width - pad.right}" y2="${pad.top + innerH}" class="drive-comparison-axis-line"></line>
        <text x="${pad.left}" y="18" class="drive-comparison-axis-title">${utils.escapeHtml(axisTitle)}</text>
        ${seriesSvg}
        ${xLabels}
      </svg>
    `;
    const tableRows = rows.map((row) => `
      <tr>
        <td>${utils.escapeHtml(row.label)}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.broadcast))}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.online))}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.mail))}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.total))}</td>
        <td>${utils.escapeHtml(utils.formatCount(row.pledges))}</td>
        <td>${utils.escapeHtml(utils.formatCount(row.fundraiserCount))}</td>
      </tr>
    `).join('');
    els.driveComparisonTable.innerHTML = `
      <div class="table-wrap drive-comparison-results-wrap">
        <table class="programs-table drive-comparison-results-table">
          <thead><tr><th>Period</th><th>Broadcast $</th><th>Online $</th><th>Mail $</th><th>Total raised $</th><th>Pledges</th><th>Fundraisers</th></tr></thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    `;
    const totalFundraisers = rows.reduce((sum, row) => sum + row.fundraiserCount, 0);
    const comparisonLabel = mode === 'quarter' ? `Q${quarter} year-over-year` : 'annual totals';
    if (els.driveComparisonSummary) els.driveComparisonSummary.textContent = `${comparisonLabel}: ${utils.formatCount(totalFundraisers)} fundraiser period${totalFundraisers === 1 ? '' : 's'} included.`;
  }

  function fundraiserGraphDateLabel(dateKey = '') {
    if (!dateKey) return 'Unknown date';
    const parsed = new Date(`${dateKey}T00:00:00`);
    if (Number.isNaN(parsed.getTime())) return dateKey;
    return parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function fundraiserGraphBuildDailyRows(schedule = {}, importedRows = []) {
    const rows = importedRowsForSchedule(schedule, importedRows || []);
    const byDate = new Map();
    rows.forEach((row) => {
      const dateKey = importedRowDateKey(row);
      if (!dateKey) return;
      if (!byDate.has(dateKey)) {
        byDate.set(dateKey, {
          dateKey,
          label: fundraiserGraphDateLabel(dateKey),
          broadcast: 0,
          programSpecific: 0,
          nonSpecific: 0,
          pledges: 0,
          rows: 0
        });
      }
      const entry = byDate.get(dateKey);
      const dollars = Number(row?.dollars || 0) || 0;
      entry.broadcast += dollars;
      entry.pledges += Number(row?.pledge_count || row?.pledges || 0) || 0;
      entry.rows += 1;
      if (importedRowIsNonSpecific(row)) entry.nonSpecific += dollars;
      else entry.programSpecific += dollars;
    });
    return [...byDate.values()].sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  }

  function fundraiserGraphTopPrograms(schedule = {}, importedRows = []) {
    const rows = importedRowsForSchedule(schedule, importedRows || []);
    const byProgram = new Map();
    rows.forEach((row) => {
      const title = utils.normalizeText(row?.matched_library_title || row?.program_title || row?.title || row?.imported_program_title || 'Unknown');
      const key = importedRowIsNonSpecific(row) ? '.non-specific' : (utils.normalizeLookupKey(title) || title);
      if (!byProgram.has(key)) byProgram.set(key, { title, dollars: 0, pledges: 0, airings: 0 });
      const entry = byProgram.get(key);
      entry.dollars += Number(row?.dollars || 0) || 0;
      entry.pledges += Number(row?.pledge_count || row?.pledges || 0) || 0;
      entry.airings += 1;
    });
    return [...byProgram.values()]
      .filter((entry) => entry.dollars > 0 || entry.pledges > 0 || entry.airings > 0)
      .sort((a, b) => b.dollars - a.dollars || b.pledges - a.pledges || a.title.localeCompare(b.title));
  }

  function fundraiserGraphRenderChart(schedule = {}, dailyRows = [], importedRows = []) {
    if (!els.fundraiserGraphChart || !els.fundraiserGraphTable || !els.fundraiserGraphSummary) return;
    const title = schedule?.title || 'Selected fundraiser';
    const startEnd = [utils.formatDate(schedule?.startDate, ''), utils.formatDate(schedule?.endDate, '')].filter(Boolean).join(' – ');
    const view = els.fundraiserGraphChartView?.value === 'pledges' ? 'pledges' : 'dollars';
    const totals = dailyRows.reduce((acc, row) => {
      acc.broadcast += Number(row.broadcast || 0) || 0;
      acc.programSpecific += Number(row.programSpecific || 0) || 0;
      acc.nonSpecific += Number(row.nonSpecific || 0) || 0;
      acc.pledges += Number(row.pledges || 0) || 0;
      acc.rows += Number(row.rows || 0) || 0;
      return acc;
    }, { broadcast: 0, programSpecific: 0, nonSpecific: 0, pledges: 0, rows: 0 });

    els.fundraiserGraphSummary.textContent = `${title}${startEnd ? ` · ${startEnd}` : ''} · ${utils.formatMoney(totals.broadcast)} broadcast dollars · ${utils.formatCount(totals.pledges)} pledge${totals.pledges === 1 ? '' : 's'}.`;

    if (!dailyRows.length) {
      els.fundraiserGraphChart.innerHTML = '<div class="drive-comparison-empty">No imported pledge results are attached to this fundraiser yet.</div>';
      els.fundraiserGraphTable.innerHTML = '';
      return;
    }

    const width = 840;
    const height = 310;
    const pad = { left: 64, right: 28, top: 30, bottom: 64 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;
    const valueKey = view === 'pledges' ? 'pledges' : 'broadcast';
    const maxValue = Math.max(1, ...dailyRows.map((row) => Number(row[valueKey] || 0) || 0));
    const xFor = (index) => dailyRows.length === 1 ? pad.left + (innerW / 2) : pad.left + (innerW * index / (dailyRows.length - 1));
    const yFor = (value) => pad.top + innerH - ((Number(value || 0) || 0) / maxValue * innerH);
    const formatValue = view === 'pledges'
      ? (value) => utils.formatCount(Math.round(Number(value || 0) || 0))
      : (value) => driveComparisonFormatCompactMoney(value);
    const fullFormatValue = view === 'pledges'
      ? (value) => utils.formatCount(Math.round(Number(value || 0) || 0))
      : (value) => utils.formatMoney(value);
    const axisTitle = view === 'pledges' ? 'Pledges' : 'Broadcast dollars';
    const points = dailyRows.map((row, index) => ({ row, x: xFor(index), y: yFor(row[valueKey]), value: row[valueKey] }));
    const grid = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const y = pad.top + innerH - (ratio * innerH);
      const value = maxValue * ratio;
      return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" class="drive-comparison-grid-line"></line><text x="${pad.left - 10}" y="${y + 4}" text-anchor="end" class="drive-comparison-axis-label">${utils.escapeHtml(formatValue(value))}</text>`;
    }).join('');
    const path = driveComparisonPointPath(points);
    const pointDots = points.map((point) => `<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="3.8" class="fundraiser-graph-dot"><title>${utils.escapeHtml(`${point.row.label}: ${fullFormatValue(point.value)} · ${utils.formatCount(point.row.pledges)} pledges`)}</title></circle>`).join('');
    const xLabels = dailyRows.map((row, index) => {
      const x = xFor(index);
      return `<text x="${x}" y="${height - 34}" text-anchor="middle" class="drive-comparison-x-label">${utils.escapeHtml(row.label)}</text>`;
    }).join('');
    const note = view === 'pledges'
      ? 'Showing pledge count by day for the selected fundraiser only.'
      : 'Showing broadcast dollars by day for the selected fundraiser only.';

    els.fundraiserGraphChart.innerHTML = `
      <div class="drive-comparison-legend-row">
        <div class="drive-comparison-legend"><span class="drive-comparison-legend-item"><span></span>${utils.escapeHtml(axisTitle)}</span></div>
        <div class="drive-comparison-view-note">${utils.escapeHtml(note)}</div>
      </div>
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Fundraiser ${view === 'pledges' ? 'pledges' : 'dollars'} by day chart">
        <rect x="0" y="0" width="${width}" height="${height}" class="drive-comparison-chart-bg"></rect>
        ${grid}
        <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + innerH}" class="drive-comparison-axis-line"></line>
        <line x1="${pad.left}" y1="${pad.top + innerH}" x2="${width - pad.right}" y2="${pad.top + innerH}" class="drive-comparison-axis-line"></line>
        <text x="${pad.left}" y="18" class="drive-comparison-axis-title">${utils.escapeHtml(axisTitle)}</text>
        ${dailyRows.length > 1 ? `<path d="${path}" fill="none" class="fundraiser-graph-line"></path>` : ''}
        ${pointDots}
        ${xLabels}
      </svg>`;

    const programRows = fundraiserGraphTopPrograms(schedule, importedRows).slice(0, 30);
    const dayRows = dailyRows.map((row) => `
      <tr>
        <td>${utils.escapeHtml(row.label)}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.broadcast))}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.programSpecific))}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.nonSpecific))}</td>
        <td>${utils.escapeHtml(utils.formatCount(row.pledges))}</td>
        <td>${utils.escapeHtml(utils.formatCount(row.rows))}</td>
      </tr>`).join('');
    const programTableRows = programRows.map((row) => `
      <tr>
        <td>${utils.escapeHtml(row.title)}</td>
        <td>${utils.escapeHtml(utils.formatMoney(row.dollars))}</td>
        <td>${utils.escapeHtml(utils.formatCount(row.pledges))}</td>
        <td>${utils.escapeHtml(utils.formatCount(row.airings))}</td>
      </tr>`).join('');
    els.fundraiserGraphTable.innerHTML = `
      <div class="table-wrap drive-comparison-results-wrap">
        <table class="programs-table drive-comparison-results-table">
          <thead><tr><th>Day</th><th>Broadcast $</th><th>Program $</th><th>Non-specific $</th><th>Pledges</th><th>Rows</th></tr></thead>
          <tbody>${dayRows}</tbody>
        </table>
      </div>
      <div class="table-wrap drive-comparison-results-wrap fundraiser-graph-program-wrap">
        <table class="programs-table drive-comparison-results-table">
          <thead><tr><th>Program / bucket</th><th>Dollars</th><th>Pledges</th><th>Rows</th></tr></thead>
          <tbody>${programTableRows || '<tr><td colspan="4" class="placeholder-row">No program-level pledge rows yet.</td></tr>'}</tbody>
        </table>
      </div>`;
  }

  async function renderFundraiserGraph() {
    const schedule = getActiveSchedule();
    if (!els.fundraiserGraphChart || !els.fundraiserGraphSummary) return;
    if (!schedule) {
      els.fundraiserGraphSummary.textContent = 'Select a fundraiser first.';
      els.fundraiserGraphChart.innerHTML = '<div class="drive-comparison-empty">Select a fundraiser from the Open fundraiser dropdown before opening this graph.</div>';
      if (els.fundraiserGraphTable) els.fundraiserGraphTable.innerHTML = '';
      return;
    }
    els.fundraiserGraphChart.innerHTML = '<div class="drive-comparison-empty">Loading fundraiser graph…</div>';
    try {
      const rows = await ensureScheduleImportedAiringsLoaded();
      const dailyRows = fundraiserGraphBuildDailyRows(schedule, rows);
      fundraiserGraphRenderChart(schedule, dailyRows, rows);
    } catch (error) {
      console.error(error);
      els.fundraiserGraphChart.innerHTML = `<div class="drive-comparison-empty error">${utils.escapeHtml(error?.message || 'Could not load fundraiser graph data.')}</div>`;
      els.fundraiserGraphSummary.textContent = 'Fundraiser graph failed to load.';
    }
  }

  async function openFundraiserGraph() {
    const schedule = getActiveSchedule();
    if (!schedule) {
      setNotice('Select a fundraiser before opening its graph.', 'warn');
      return;
    }
    els.fundraiserGraphBackdrop?.classList.remove('hidden');
    els.fundraiserGraphModal?.classList.remove('hidden');
    document.body.classList.add('modal-open');
    await renderFundraiserGraph();
  }

  function closeFundraiserGraph() {
    els.fundraiserGraphBackdrop?.classList.add('hidden');
    els.fundraiserGraphModal?.classList.add('hidden');
    document.body.classList.remove('modal-open');
  }

  async function renderDriveComparison() {
    if (!els.driveComparisonChart) return;
    els.driveComparisonChart.innerHTML = '<div class="drive-comparison-empty">Loading fundraiser comparison…</div>';
    try {
      const rows = await ensureScheduleImportedAiringsLoaded();
      const defaults = driveComparisonDefaults(rows);
      if (els.driveComparisonStartDate && !els.driveComparisonStartDate.value) els.driveComparisonStartDate.value = defaults.startDate;
      if (els.driveComparisonEndDate && !els.driveComparisonEndDate.value) els.driveComparisonEndDate.value = defaults.endDate;
      if (els.driveComparisonQuarter && !els.driveComparisonQuarter.value) els.driveComparisonQuarter.value = defaults.quarter;
      const buckets = driveComparisonBuildSeriesRows(rows);
      driveComparisonRenderChart(buckets);
    } catch (error) {
      console.error(error);
      els.driveComparisonChart.innerHTML = `<div class="drive-comparison-empty error">${utils.escapeHtml(error?.message || 'Could not load drive comparison data.')}</div>`;
      if (els.driveComparisonSummary) els.driveComparisonSummary.textContent = 'Drive comparison failed to load.';
    }
  }

  async function openDriveComparison() {
    els.driveComparisonBackdrop?.classList.remove('hidden');
    els.driveComparisonModal?.classList.remove('hidden');
    document.body.classList.add('modal-open');
    await renderDriveComparison();
  }

  function closeDriveComparison() {
    els.driveComparisonBackdrop?.classList.add('hidden');
    els.driveComparisonModal?.classList.add('hidden');
    document.body.classList.remove('modal-open');
  }

  function bindEvents() {
    document.addEventListener('wnmu:performance-ready', refreshScheduleExpectationViews);
    els.newScheduleButton?.addEventListener('click', resetToNewScheduleDraft);
    els.scheduleMobileNewButton?.addEventListener('click', resetToNewScheduleDraft);
    els.driveComparisonButton?.addEventListener('click', () => { void openDriveComparison(); });
    els.driveComparisonCloseButton?.addEventListener('click', closeDriveComparison);
    els.driveComparisonBackdrop?.addEventListener('click', closeDriveComparison);
    els.driveComparisonRefreshButton?.addEventListener('click', () => { void renderDriveComparison(); });
    [els.driveComparisonStartDate, els.driveComparisonEndDate, els.driveComparisonMode, els.driveComparisonQuarter, els.driveComparisonChartView]
      .filter(Boolean)
      .forEach((node) => node.addEventListener('change', () => { void renderDriveComparison(); }));
    const handleScheduleSelectChange = (event) => {
      const scheduleId = String(event.target?.value || '');
      if (!scheduleId) return;
      if (scheduleId === DELETE_ACTIVE_SCHEDULE_OPTION) {
        const activeId = state.activeScheduleId || '';
        if (event.target) event.target.value = activeId;
        if (activeId) void requestDeleteSchedule(activeId);
        return;
      }
      activateScheduleById(scheduleId, { focusCalendar: true });
    };
    const reopenSelectedSchedule = (event) => {
      const scheduleId = String(event.target?.value || state.activeScheduleId || '');
      if (!scheduleId || scheduleId === DELETE_ACTIVE_SCHEDULE_OPTION || scheduleId !== state.activeScheduleId) return;
      const pane=document.querySelector('[data-workspace-pane="scheduling"]');
      if (pane && pane.dataset.mobileMode !== 'calendar') {
        pane.dataset.mobileMode='calendar';
        App.app?.ensureMobileModeControls?.();
      }
    };
    const schedulingPane = document.querySelector('[data-workspace-pane="scheduling"]');
    schedulingPane?.addEventListener('click', event => {
      const panelButton = event.target.closest('[data-schedule-open-panel]');
      if (panelButton) {
        const panel = document.getElementById(panelButton.dataset.scheduleOpenPanel);
        if (panel) { panel.open = true; panel.scrollIntoView({block:'nearest',behavior:'smooth'}); panel.querySelector('summary')?.focus({preventScroll:true}); }
      }
      const action = event.target.closest('.schedule-action-items button, .schedule-action-items a');
      if (action && !action.closest('.schedule-hours-adjust')) action.closest('.schedule-action-menu')?.removeAttribute('open');
      const summary = event.target.closest('.schedule-action-menu > summary');
      if (summary) schedulingPane.querySelectorAll('.schedule-action-menu[open]').forEach(menu=>{if(menu!==summary.parentElement)menu.open=false;});
    });
    document.addEventListener('click',event=>{
      if(!event.target.closest('.schedule-action-menu')) schedulingPane?.querySelectorAll('.schedule-action-menu[open]').forEach(menu=>menu.open=false);
    });
    document.addEventListener('keydown',event=>{
      if(event.key==='Escape') schedulingPane?.querySelectorAll('.schedule-action-menu[open]').forEach(menu=>{menu.open=false;});
    });
    els.scheduleDesktopSelect?.addEventListener('change', handleScheduleSelectChange);
    els.scheduleMobileSelect?.addEventListener('change', handleScheduleSelectChange);
    els.scheduleDesktopSelect?.addEventListener('click', reopenSelectedSchedule);
    els.scheduleMobileSelect?.addEventListener('click', reopenSelectedSchedule);
    els.scheduleGenerateButton?.addEventListener('click', () => { void createOrUpdateScheduleFromDraft(); });
    els.scheduleBuildFromImportsButton?.addEventListener('click', () => { void openScheduleRepairOptions(); });
    els.scheduleRebuildFromImportsButton?.addEventListener('click', () => { void openScheduleRepairOptions(); });
    els.scheduleFundraiserGraphButton?.addEventListener('click', () => { void openFundraiserGraph(); });
    els.fundraiserGraphCloseButton?.addEventListener('click', closeFundraiserGraph);
    els.fundraiserGraphBackdrop?.addEventListener('click', closeFundraiserGraph);
    els.fundraiserGraphRefreshButton?.addEventListener('click', () => { void renderFundraiserGraph(); });
    els.fundraiserGraphChartView?.addEventListener('change', () => { void renderFundraiserGraph(); });
    const saveScheduleDraft = () => { void saveActiveScheduleDraft(); };
    els.fundraiserTitleInput?.addEventListener('change', saveScheduleDraft);
    els.fundraiserTitleInput?.addEventListener('blur', saveScheduleDraft);
    els.fundraiserTitleInput?.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); saveScheduleDraft(); } });
    els.fundraiserStartInput?.addEventListener('change', saveScheduleDraft);
    els.fundraiserEndInput?.addEventListener('change', saveScheduleDraft);
    els.fundraiserOnlineInput?.addEventListener('change', () => {void saveActiveScheduleDraft({financialField:'online'});});
    els.fundraiserMailInput?.addEventListener('change', () => {void saveActiveScheduleDraft({financialField:'mail'});});
    els.fundraiserGoalInput?.addEventListener('change', () => {void saveActiveScheduleDraft({financialField:'goal'});});
    els.scheduleList?.addEventListener('click', (event) => {
      const open = event.target.closest('[data-schedule-id]');
      if (open) {
        activateScheduleById(open.dataset.scheduleId, { focusCalendar: true });
        return;
      }
      const del = event.target.closest('[data-delete-schedule-id], [data-delete-invalid-schedule-id]');
      if (del) {
        const scheduleId = del.dataset.deleteScheduleId || del.dataset.deleteInvalidScheduleId;
        if (scheduleId) void requestDeleteSchedule(scheduleId);
      }
    });
    els.scheduleGrid?.addEventListener('click', (event) => {
      if (event.target.closest('[data-placement-transfer-toggle], [data-grid-transfer-placement-id]')) return;
      const timeLabel = event.target.closest('[data-schedule-row-minutes]');
      if (timeLabel) {
        hideScheduleContextMenu();
        const minutes = Number(timeLabel.dataset.scheduleRowMinutes);
        if (Number.isFinite(minutes)) {
          state.scheduleHighlightedRowMinutes = Number(state.scheduleHighlightedRowMinutes) === minutes ? null : minutes;
          renderScheduleGrid();
        }
        return;
      }
      hideScheduleContextMenu();
      const block = event.target.closest('[data-placement-id]');
      if (block) {
        const schedule = getActiveSchedule();
        const placement = findPlacementById(schedule, block.dataset.placementId);
        if (placement) openScheduleModal({ key: `${placement.dateKey}|${placement.startMinutes}`, dateKey: placement.dateKey, minutes: placement.startMinutes });
        return;
      }
      const slot = event.target.closest('[data-slot-key]');
      if (!slot) return;
      openScheduleModal({ key: slot.dataset.slotKey, dateKey: slot.dataset.dateKey, minutes: Number(slot.dataset.minutes || 0) });
    });
    els.scheduleGrid?.addEventListener('contextmenu', (event) => {
      showScheduleContextMenu(event, event.target);
    });
    els.scheduleGrid?.addEventListener('dragstart', (event) => {
      if (!canScheduleEdit()) return;
      const block = event.target.closest('[data-placement-id]');
      if (!block) return;
      state.draggedPlacementId = block.dataset.placementId;
      if (event.dataTransfer) {
        event.dataTransfer.setData('text/plain', block.dataset.placementId);
        event.dataTransfer.effectAllowed = 'move';
      }
    });
    els.scheduleGrid?.addEventListener('dragend', () => {
      state.draggedPlacementId = '';
      els.scheduleGrid.querySelectorAll('.schedule-slot.drag-target').forEach((node) => node.classList.remove('drag-target'));
    });
    els.scheduleGrid?.addEventListener('dragover', (event) => {
      if (!canScheduleEdit()) return;
      const slot = event.target.closest('[data-slot-key]');
      if (!slot || !state.draggedPlacementId) return;
      event.preventDefault();
      slot.classList.add('drag-target');
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    });
    els.scheduleGrid?.addEventListener('dragleave', (event) => {
      const slot = event.target.closest('[data-slot-key]');
      if (slot) slot.classList.remove('drag-target');
    });
    els.scheduleGrid?.addEventListener('drop', (event) => {
      if (!canScheduleEdit()) return;
      const slot = event.target.closest('[data-slot-key]');
      const placementId = state.draggedPlacementId || event.dataTransfer?.getData('text/plain');
      if (!slot || !placementId) return;
      event.preventDefault();
      slot.classList.remove('drag-target');
      void movePlacement(placementId, slot.dataset.dateKey, Number(slot.dataset.minutes || 0));
    });
    els.scheduleGrid?.addEventListener('change', (event) => {
      const breakBox = event.target.closest('[data-grid-break-info-placement-id]');
      if (breakBox) { event.stopPropagation(); toggleBreakInfoComplete(breakBox.dataset.gridBreakInfoPlacementId, breakBox.checked); return; }
      const checkbox = event.target.closest('[data-grid-transfer-placement-id]');
      if (!checkbox) return;
      event.stopPropagation();
      toggleTransferred(checkbox.dataset.gridTransferPlacementId, checkbox.checked);
    });
    els.scheduleGrid?.addEventListener('scroll', queueScheduleInlineScrollbarSync, { passive: true });
    els.scheduleGrid?.addEventListener('mousedown', (event) => {
      const thumb = event.target.closest('.schedule-inline-scrollbar-thumb');
      const rail = event.target.closest('.schedule-inline-scrollbar');
      if (!thumb || !rail || !els.scheduleGrid) return;
      event.preventDefault();
      scheduleInlineScrollbar.dragActive = true;
      scheduleInlineScrollbar.dragStartY = event.clientY;
      scheduleInlineScrollbar.dragStartScrollTop = els.scheduleGrid.scrollTop || 0;
      document.body.classList.add('schedule-inline-scrollbar-dragging');
    });
    els.scheduleGrid?.addEventListener('click', (event) => {
      const rail = event.target.closest('.schedule-inline-scrollbar');
      const thumb = event.target.closest('.schedule-inline-scrollbar-thumb');
      if (!rail || thumb || !els.scheduleGrid) return;
      const rect = rail.getBoundingClientRect();
      const thumbEl = rail.querySelector('.schedule-inline-scrollbar-thumb');
      const thumbHeight = thumbEl?.offsetHeight || 44;
      const trackHeight = rail.clientHeight || 1;
      const maxThumbTravel = Math.max(1, trackHeight - thumbHeight);
      const clickY = Math.max(0, Math.min(trackHeight, event.clientY - rect.top - (thumbHeight / 2)));
      const scrollRange = Math.max(1, els.scheduleGrid.scrollHeight - els.scheduleGrid.clientHeight);
      els.scheduleGrid.scrollTop = (clickY / maxThumbTravel) * scrollRange;
      queueScheduleInlineScrollbarSync();
    });
    els.scheduleProgramSearch?.addEventListener('input', (event) => {
      state.scheduleProgramQuery = event.target.value || '';
      window.clearTimeout(scheduleProgramSearchTimer);
      scheduleProgramSearchTimer = window.setTimeout(()=>renderProgramPicker({resultsOnly:true}), 120);
    });
    els.scheduleProgramPicker?.addEventListener('click', (event) => {
      const saveWindow = event.target.closest('#schedule-fundraising-window-save-button');
      if (saveWindow) {
        event.preventDefault();
        event.stopPropagation();
        void saveFundraisingWindowToSelectedSlot(true);
        return;
      }
      const removeWindow = event.target.closest('#schedule-fundraising-window-remove-button');
      if (removeWindow) {
        event.preventDefault();
        event.stopPropagation();
        void removeFundraisingWindowFromSelectedSlot(true);
        return;
      }
      const saveRegular = event.target.closest('#schedule-regular-save-button');
      if (saveRegular) {
        event.preventDefault();
        event.stopPropagation();
        void saveRegularScheduleToSelectedSlot(true);
        return;
      }
      const save = event.target.closest('#schedule-placeholder-save-button');
      if (save) {
        event.preventDefault();
        event.stopPropagation();
        void savePlaceholderToSelectedSlot(false);
        return;
      }
      const find = event.target.closest('#schedule-placeholder-find-button');
      if (find) {
        event.preventDefault();
        event.stopPropagation();
        findProgramsForPlaceholder();
      }
    });
    els.scheduleProgramPicker?.addEventListener('change', (event) => {
      if (event.target?.id !== 'schedule-filter-new-fundraiser') return;
      state.scheduleFilterNewThisFundraiser = Boolean(event.target.checked);
      renderProgramPicker({resultsOnly:true});
    });
    els.scheduleProgramTopicSelect?.addEventListener('change', (event) => { state.scheduleProgramTopicFilter = event.target.value || ''; renderProgramPicker({resultsOnly:true}); });
    els.scheduleFilterUnaired?.addEventListener('change', (event) => { state.scheduleFilterUnaired = Boolean(event.target.checked); renderProgramPicker({resultsOnly:true}); });
    els.scheduleFilterRightsStartYear?.addEventListener('change', (event) => { state.scheduleFilterRightsStartYear = Boolean(event.target.checked); renderProgramPicker({resultsOnly:true}); });
    els.scheduleFilterTopEarner?.addEventListener('change', (event) => { state.scheduleFilterTopEarner = Boolean(event.target.checked); renderProgramPicker({resultsOnly:true}); });
    els.scheduleBreakModeSelect?.addEventListener('change', () => { void updateBreakMode().catch((error) => setNotice(error?.message || 'Could not update break mode.', 'warn')); });
    els.scheduleManualResultSaveButton?.addEventListener('click', () => { void saveManualResultToSelectedPlacement(); });
    els.scheduleManualResultClearButton?.addEventListener('click', () => { void clearManualResultFromSelectedPlacement(); });
    els.scheduleProgramResults?.addEventListener('click', (event) => {
      const back = event.target.closest('[data-schedule-advisor-back]');
      if (back) {
        event.preventDefault();
        event.stopPropagation();
        closeScheduleAdvisorTopic();
        return;
      }
      const btn = event.target.closest('.schedule-program-assign-button');
      if (!btn) return;
      const rightsOk = btn.dataset.rightsOk !== 'false';
      const reason = btn.dataset.rightsReason || '';
      if (!rightsOk) {
        showScheduleModalWarning(reason || 'This title is out of rights for the selected slot.', 'bad');
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void assignProgramToSelectedSlot(btn.dataset.programId, { isNonPledge: false });
    });
    els.scheduleSlotRescue?.addEventListener('click', (event) => {
      const toggle = event.target.closest('[data-rescue-toggle]');
      if (toggle) {
        event.preventDefault();
        const target = [...(els.scheduleSlotRescue?.querySelectorAll('[data-rescue-detail]') || [])]
          .find((node) => node.getAttribute('data-rescue-detail') === String(toggle.dataset.rescueToggle || ''));
        if (target) target.classList.toggle('hidden');
        return;
      }
      const place = event.target.closest('[data-rescue-place]');
      if (!place) return;
      event.preventDefault();
      event.stopPropagation();
      void rescueImportedRowToSelectedSlot(place.dataset.rescuePlace);
    });
    els.scheduleClearPlacementButton?.addEventListener('click', () => { void clearSelectedPlacement(); });
    els.scheduleUndoButton?.addEventListener('click', () => { void undoScheduleEdit(); });
    els.scheduleZoomInButton?.addEventListener('click', () => adjustZoom(0.15));
    els.scheduleZoomOutButton?.addEventListener('click', () => adjustZoom(-0.15));
    els.scheduleStartEarlierButton?.addEventListener('click', () => adjustRange('start', -1));
    els.scheduleStartLaterButton?.addEventListener('click', () => adjustRange('start', 1));
    els.scheduleEndEarlierButton?.addEventListener('click', () => adjustRange('end', -1));
    els.scheduleEndLaterButton?.addEventListener('click', () => adjustRange('end', 1));
    const openDailyRundown = () => { void exportScheduleView(); };
    const openPrintCalendar = () => { void printScheduleCalendarView(); };
    els.scheduleExportButton?.addEventListener('click', openDailyRundown);
    els.scheduleDailyRundownButton?.addEventListener('click', openDailyRundown);
    els.scheduleMobileDailyRundownButton?.addEventListener('click', openDailyRundown);
    els.schedulePrintCalendarButton?.addEventListener('click', openPrintCalendar);
    els.scheduleMobilePrintCalendarButton?.addEventListener('click', openPrintCalendar);
    els.scheduleProgramDetails?.addEventListener('change', (event) => {
      const breakBox = event.target.closest('[data-break-info-placement-id]');
      if (breakBox) { toggleBreakInfoComplete(breakBox.dataset.breakInfoPlacementId, breakBox.checked); return; }
      const checkbox = event.target.closest('[data-transfer-placement-id]');
      if (!checkbox) return;
      toggleTransferred(checkbox.dataset.transferPlacementId, checkbox.checked);
    });
    els.scheduleCopyPlacementButton?.addEventListener('click', () => { copySelectedPlacement(true); });
    els.schedulePastePlacementButton?.addEventListener('click', () => { void pasteClipboardToSelectedSlot(true); });
    els.scheduleProgramModal?.addEventListener('click', (event) => event.stopPropagation());
    const scheduleModalHeader = els.scheduleProgramModal?.querySelector('.detail-header');
    scheduleModalHeader?.addEventListener('pointerdown', startScheduleModalDrag);
    window.addEventListener('pointermove', handleScheduleModalDrag, { passive: false });
    window.addEventListener('pointerup', stopScheduleModalDrag);
    window.addEventListener('pointercancel', stopScheduleModalDrag);
    els.scheduleProgramBackdrop?.addEventListener('click', closeScheduleModal);
    document.addEventListener('click', (event) => {
      const menu = document.getElementById('schedule-context-menu');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(event.target)) hideScheduleContextMenu();
    });
    window.addEventListener('scroll', hideScheduleContextMenu, true);
    window.addEventListener('resize', hideScheduleContextMenu);
    window.addEventListener('resize', queueScheduleInlineScrollbarSync);
    window.addEventListener('resize', keepScheduleModalInViewport);
    window.addEventListener('mousemove', handleInlineScrollbarDrag);
    window.addEventListener('mouseup', stopInlineScrollbarDrag);
    els.scheduleProgramCloseButton?.addEventListener('click', closeScheduleModal);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        hideScheduleContextMenu();
        if (!els.scheduleProgramModal?.classList.contains('hidden')) closeScheduleModal();
        if (!els.driveComparisonModal?.classList.contains('hidden')) closeDriveComparison();
        if (!els.fundraiserGraphModal?.classList.contains('hidden')) closeFundraiserGraph();
      }
      const mod = event.metaKey || event.ctrlKey;
      const activeTag = document.activeElement?.tagName || '';
      const activeEditable = Boolean(document.activeElement?.isContentEditable);
      const inField = /INPUT|TEXTAREA|SELECT/.test(activeTag) || activeEditable;
      if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z' && state.activeWorkspace === 'scheduling' && !inField) {
        event.preventDefault();
        void undoScheduleEdit();
        return;
      }
      if (els.scheduleProgramModal?.classList.contains('hidden')) return;
      if (!mod) return;
      if (event.key.toLowerCase() === 'c' && !inField) {
        event.preventDefault();
        copySelectedPlacement();
      }
      if (event.key.toLowerCase() === 'v' && !inField) {
        event.preventDefault();
        void pasteClipboardToSelectedSlot();
      }
    });
  }

  async function refreshImportedAiringMarkers() {
    cachedScheduleAdvisorEvidence = { key: '', rows:null, values:new Map() };
    scheduleAdvisorPreload = null;
    state.scheduleAiringHistoryLoaded = false;
    state.scheduleAiringHistoryLoading = false;
    state.scheduleImportedSlotMap = new Set();
    state.scheduleImportedAiringsCache = null;
    state.scheduleImportedAiringsPromise = null;
    state.scheduleImportedAiringsLoadedAt = 0;
    importedScheduleTotalsHydration.clear();
    (state.schedules || []).forEach((schedule) => {
      if (schedule) {
        delete schedule.__importedTotalsSignature;
        if (schedule.meta) delete schedule.meta.importedTotalsHydratedSignature;
      }
    });
    await ensureScheduleAiringHistoryLoaded();
    const active = getActiveSchedule();
    if (active) await ensureScheduleImportedTotals(active);
  }

  function renderAll() {
    const schedulingPane = document.querySelector('[data-workspace-pane="scheduling"]');
    if (schedulingPane) schedulingPane.dataset.scheduleState = getActiveSchedule() ? 'active' : 'empty';
    populateScheduleTopicSelect();
    renderScheduleList();
    renderScheduleForm();
    renderScheduleGrid();
    renderHomeDriveSummary();
    updateScheduleUndoButton();
  }

  App.schedulingUi = {
    loadSchedules,
    warmup,
    ensureReady,
    renderAll,
    bindEvents,
    renderScheduleGrid,
    renderScheduleList,
    renderHomeDriveSummary,
    renderScheduledProgramDetails,
    invalidateScheduleDetail,
    refreshImportedAiringMarkers,
    buildSchedulesFromImportedReports,
    mergeImportedRowsIntoSchedules,
    closeScheduleModal
  };
})();
