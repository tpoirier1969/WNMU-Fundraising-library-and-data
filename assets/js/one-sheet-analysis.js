(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WNMUOneSheetAnalysis = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SEASONS = ['March', 'June', 'August', 'December'];
  const MAIN_SCHEDULE_TOLERANCE_DAYS = 3;
  const REPORT_ONLY_EVENT_MAX_DAYS = 1;

  function text(value) {
    return String(value ?? '').trim();
  }

  function lookupKey(value) {
    return text(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function titleCaseLabel(value) {
    const raw = text(value);
    if (!raw) return '';
    return raw.split(/([\s\-/&]+)/).map((part) => {
      if (!/^[A-Za-z]+$/.test(part)) return part;
      if (/^[A-Z]{2,4}$/.test(part)) return part;
      return `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`;
    }).join('');
  }

  function canonicalCategory(value, fallback = 'Uncategorized') {
    const raw = text(value);
    return raw ? titleCaseLabel(raw) : fallback;
  }

  function nolaKey(value) {
    return text(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
  }

  function parseDate(value) {
    const raw = text(value);
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const [year, month, day] = raw.split('-').map(Number);
      const date = new Date(year, month - 1, day);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function dateKey(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function dateOrdinal(value) {
    const raw = text(value).slice(0, 10);
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const ordinal = Date.UTC(year, month - 1, day) / 86400000;
    const probe = new Date(ordinal * 86400000);
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return null;
    return ordinal;
  }

  function dateDistanceDays(a, b) {
    const first = dateOrdinal(a);
    const second = dateOrdinal(b);
    return Number.isFinite(first) && Number.isFinite(second) ? Math.abs(first - second) : null;
  }

  function dateRangeDays(startDate, endDate) {
    const start = dateOrdinal(startDate);
    const end = dateOrdinal(endDate);
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) + 1 : 0;
  }

  function shiftDateKey(value, days) {
    const ordinal = dateOrdinal(value);
    if (!Number.isFinite(ordinal)) return '';
    const probe = new Date((ordinal + Number(days || 0)) * 86400000);
    return `${probe.getUTCFullYear()}-${String(probe.getUTCMonth() + 1).padStart(2, '0')}-${String(probe.getUTCDate()).padStart(2, '0')}`;
  }

  function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    return Boolean(aStart && aEnd && bStart && bEnd && aStart <= bEnd && aEnd >= bStart);
  }

  function seasonForDate(value) {
    const date = value instanceof Date ? value : parseDate(value);
    if (!date) return '';
    const month = date.getMonth() + 1;
    if (month === 2 || month === 3) return 'March';
    if (month === 5 || month === 6) return 'June';
    if (month === 8 || month === 9) return 'August';
    if (month === 11 || month === 12) return 'December';
    return '';
  }

  function normalizeSchedule(row = {}) {
    const data = row.schedule_data && typeof row.schedule_data === 'object' ? row.schedule_data : {};
    const meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const startDate = text(row.start_date || data.startDate);
    const endDate = text(row.end_date || data.endDate);
    const onlineDollars = Number(data.onlineDollars ?? row.online_dollars ?? row.onlineDollars ?? 0) || 0;
    const mailDollars = Number(data.mailDollars ?? row.mail_dollars ?? row.mailDollars ?? 0) || 0;
    const historicalMailNA=Boolean(endDate&&endDate<dateKey(new Date())&&mailDollars===0&&data.mailTracked==null&&meta.mailTracked==null);
    const start = parseDate(startDate);
    return {
      id: text(row.id || data.id),
      title: text(row.title || data.title || 'Untitled fundraiser'),
      startDate,
      endDate,
      createdAt: text(row.created_at || data.createdAt),
      updatedAt: text(row.updated_at || data.updatedAt),
      placements: Array.isArray(data.placements) ? data.placements : [],
      onlineDollars,
      mailDollars,
      goalDollars: Number(data.goalDollars ?? row.goal_dollars ?? row.goalDollars ?? 0) || 0,
      onlineTracked: Boolean(data.onlineTracked ?? meta.onlineTracked ?? onlineDollars > 0),
      mailTracked: Boolean(data.mailTracked ?? meta.mailTracked ?? mailDollars > 0),
      onlineTrackedExplicit: data.onlineTracked !== undefined || meta.onlineTracked !== undefined,
      mailTrackedExplicit: data.mailTracked != null || meta.mailTracked != null || historicalMailNA,
      meta,
      season: seasonForDate(startDate),
      year: start?.getFullYear() || 0
    };
  }

  function schedulePreferenceScore(schedule = {}) {
    let score = 0;
    if (schedule.onlineTracked || schedule.mailTracked || schedule.onlineDollars || schedule.mailDollars) score += 100000;
    if ((schedule.placements || []).some((placement) => !placement?.importedFromReport)) score += 50000;
    if ((schedule.placements || []).length) score += Math.min(10000, schedule.placements.length * 10);
    const updated = Date.parse(schedule.updatedAt || schedule.createdAt || '');
    if (Number.isFinite(updated)) score += Math.floor(updated / 1000000000);
    return score;
  }

  function prepareSchedules(schedules = []) {
    const buckets = new Map();
    (schedules || []).forEach((schedule) => {
      if (!schedule) return;
      const key = schedule.startDate && schedule.endDate ? `${schedule.startDate}|${schedule.endDate}` : `id:${schedule.id}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(schedule);
    });
    const prepared = [];
    buckets.forEach((items) => {
      const ranked = [...items].sort((a, b) => schedulePreferenceScore(b) - schedulePreferenceScore(a));
      if (ranked[0]) prepared.push({ ...ranked[0], duplicateRangeCount: ranked.length });
    });
    return prepared.sort((a, b) =>
      text(b.startDate).localeCompare(text(a.startDate))
      || text(b.updatedAt).localeCompare(text(a.updatedAt))
      || text(b.title).localeCompare(text(a.title))
    );
  }

  function buildLibraryIndexes(rows = []) {
    const byId = new Map();
    const byTitle = new Map();
    const byNola = new Map();
    (rows || []).forEach((row) => {
      const id = text(row?.id);
      const title = text(row?.title);
      const nola = nolaKey(row?.nola_code);
      if (id) byId.set(id, row);
      if (title) byTitle.set(lookupKey(title), row);
      if (nola) {
        if (!byNola.has(nola)) byNola.set(nola, []);
        byNola.get(nola).push(row);
      }
    });
    return { byId, byTitle, byNola };
  }

  function libraryForPlacement(placement = {}, indexes = {}) {
    const id = text(placement.programId || placement.program_id || '');
    if (id && indexes.byId?.has(id)) return indexes.byId.get(id);
    const nola = nolaKey(placement.nolaCode || placement.nola_code || placement.nola || '');
    const title = lookupKey(placement.programTitle || placement.program_title || placement.title || '');
    if (nola) {
      const matches = indexes.byNola?.get(nola) || [];
      if (title) {
        const exact = matches.find((row) => lookupKey(row?.title) === title);
        if (exact) return exact;
      }
      if (matches.length === 1) return matches[0];
    }
    return title ? indexes.byTitle?.get(title) || null : null;
  }

  function explicitlyUnlinked(row={}) {
    return ['manual_unlinked','approved_unlinked'].includes(text(row.match_method))&&!row.program_id&&!row.pledge_program_id&&!row.manual_match_program_id;
  }
  function libraryForImportedRow(row = {}, indexes = {}) {
    if(explicitlyUnlinked(row))return null;
    const id = text(row.pledge_program_id || row.manual_match_program_id || row.program_id || '');
    if (id && indexes.byId?.has(id)) return indexes.byId.get(id);
    const nola = nolaKey(row.nola_code || row.nola || row.program_nola || '');
    const title = lookupKey(row.matched_library_title || row.program_title || row.title || row.imported_program_title || '');
    if (nola) {
      const matches = indexes.byNola?.get(nola) || [];
      if (title) {
        const exact = matches.find((candidate) => lookupKey(candidate?.title) === title);
        if (exact) return exact;
      }
      if (matches.length === 1) return matches[0];
    }
    return title ? indexes.byTitle?.get(title) || null : null;
  }

  function importedSourceIdentityCode(row = {}) {
    const raw = row?.raw_payload && typeof row.raw_payload === 'object' ? row.raw_payload : {};
    return text(
      row?.source_report_code
      || row?.imported_report_code
      || row?.imported_nola_code
      || raw?.nola_code
      || raw?.nola
      || raw?.program_nola
      || raw?.program_code
      || raw?.episode_code
      || ''
    );
  }

  function importedAiringIdentity(row = {}) {
    const sourceCode = nolaKey(importedSourceIdentityCode(row));
    if (sourceCode) return `source_code:${sourceCode}`;
    const sourceTitle = lookupKey(row?.imported_program_title || row?.program_title || row?.title || row?.name || '');
    return sourceTitle ? `source_title:${sourceTitle}` : '';
  }

  function importedNaturalKey(row = {}) {
    const identity = importedAiringIdentity(row);
    if (!identity) return '';
    return [
      lookupKey(row?.station || ''),
      identity,
      importedDateKey(row),
      text(row?.air_time || '')
    ].join('|').toLowerCase();
  }

  function validImportedDateKey(yearValue, monthValue, dayValue) {
    const year = Number(yearValue);
    const month = Number(monthValue);
    const day = Number(dayValue);
    if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return '';
    const key = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const probe = new Date(`${key}T12:00:00Z`);
    if (Number.isNaN(probe.getTime())) return '';
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return '';
    return key;
  }

  function importedReportCoverageEnd(row = {}) {
    const direct = text(row?.drive_end_date || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(direct)) return direct;
    const sourceText = [row?.fundraiser_label, row?.source_file_name].map(text).filter(Boolean).join(' ');
    if (!sourceText) return '';
    const found = [];
    for (const match of sourceText.matchAll(/\b(20\d{2})[-_]?([01]\d)[-_]?([0-3]\d)\b/g)) {
      const key = validImportedDateKey(match[1], match[2], match[3]);
      if (key) found.push(key);
    }
    for (const match of sourceText.matchAll(/\b([01]\d)([0-3]\d)(\d{2})\b/g)) {
      const key = validImportedDateKey(`20${match[3]}`, match[1], match[2]);
      if (key) found.push(key);
    }
    for (const match of sourceText.matchAll(/\b([01]\d)([0-3]\d)(20\d{2})\b/g)) {
      const key = validImportedDateKey(match[3], match[1], match[2]);
      if (key) found.push(key);
    }
    return found.sort().slice(-1)[0] || '';
  }

  function importedAiringTimestamp(row = {}) {
    for (const value of [row?.updated_at, row?.imported_at, row?.created_at]) {
      const stamp = Date.parse(value || '');
      if (Number.isFinite(stamp)) return stamp;
    }
    return 0;
  }

  function importedSnapshotKey(row = {}) {
    const sourceName = text(row?.source_file_name || '');
    const sourceKey = text(row?.source_file_key || '');
    const batch = text(row?.import_batch_id || '');
    const range = `${text(row?.drive_start_date || '').slice(0, 10)}|${text(row?.drive_end_date || '').slice(0, 10)}`;
    if (sourceName) return `source-name:${sourceName}|range:${range}`;
    if (sourceKey) return `source-key:${sourceKey}|range:${range}`;
    if (batch) return `batch:${batch}|range:${range}`;
    return `row:${text(row?.row_hash || row?.id || importedAiringTimestamp(row))}`;
  }

  function aggregateImportedSnapshot(entries = []) {
    const unique = [];
    const seen = new Set();
    for (const entry of entries) {
      const row = entry.row || {};
      const key = text(row?.row_hash || row?.id || `index:${entry.index}`);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(entry);
    }
    if (!unique.length) return {};

    const newest = [...unique].sort((a, b) =>
      importedAiringTimestamp(a.row) - importedAiringTimestamp(b.row)
      || a.index - b.index
    ).slice(-1)[0].row;
    const merged = { ...newest };
    merged.dollars = unique.reduce((sum, entry) => sum + (Number(entry.row?.dollars ?? entry.row?.contribution_amount ?? 0) || 0), 0);
    merged.pledge_count = unique.reduce((sum, entry) => sum + (Number(entry.row?.pledge_count || 0) || 0), 0);
    const minutes = unique.reduce((sum, entry) => {
      const value = Number(entry.row?.program_minutes || 0);
      return value > 0 ? sum + value : sum;
    }, 0);
    merged.program_minutes = minutes > 0 ? minutes : newest.program_minutes;

    const preferredFields = [
      'manual_match_program_id','pledge_program_id','program_id','matched_library_title',
      'program_title','title','imported_program_title','nola_code','fundraiser_label',
      'drive_start_date','drive_end_date','station','source_file_name','source_file_key','import_batch_id'
    ];
    for (const field of preferredFields) {
      const value = unique.map((entry) => entry.row?.[field]).find((candidate) => text(candidate));
      if (value != null && text(value)) merged[field] = value;
    }
    merged.__source_row_count = unique.length;
    return merged;
  }

  function canonicalizeImportedAirings(rows = []) {
    const naturalGroups = new Map();
    const chosen = [];

    (Array.isArray(rows) ? rows : []).forEach((row, index) => {
      const naturalKey = importedNaturalKey(row);
      if (!naturalKey) {
        chosen.push({ index, row });
        return;
      }
      if (!naturalGroups.has(naturalKey)) naturalGroups.set(naturalKey, new Map());
      const snapshots = naturalGroups.get(naturalKey);
      const snapshotKey = importedSnapshotKey(row);
      if (!snapshots.has(snapshotKey)) snapshots.set(snapshotKey, { rows: [], reportEnd: '', timestamp: 0, lastIndex: index });
      const snapshot = snapshots.get(snapshotKey);
      snapshot.rows.push({ row, index });
      snapshot.reportEnd = [snapshot.reportEnd, importedReportCoverageEnd(row)].sort().slice(-1)[0] || '';
      snapshot.timestamp = Math.max(snapshot.timestamp, importedAiringTimestamp(row));
      snapshot.lastIndex = Math.max(snapshot.lastIndex, index);
    });

    naturalGroups.forEach((snapshots) => {
      const best = [...snapshots.values()].sort((a, b) =>
        b.reportEnd.localeCompare(a.reportEnd)
        || b.timestamp - a.timestamp
        || b.lastIndex - a.lastIndex
      )[0];
      if (!best) return;
      chosen.push({
        index: Math.min(...best.rows.map((entry) => entry.index)),
        row: aggregateImportedSnapshot(best.rows)
      });
    });

    return chosen.sort((a, b) => a.index - b.index).map((entry) => entry.row);
  }

  function importedDateKey(row = {}) {
    const direct = text(row.air_date || row.drive_date);
    if (direct) return direct.slice(0, 10);
    return dateKey(parseDate(row.aired_at));
  }

  function importedStartMinutes(row = {}) {
    const raw = text(row.air_time || '');
    const match = raw.match(/^(\d{1,2}):(\d{2})/);
    if (match) return (Number(match[1]) * 60) + Number(match[2]);
    const date = new Date(row.aired_at || '');
    return Number.isNaN(date.getTime()) ? null : (date.getHours() * 60) + date.getMinutes();
  }

  function importedTitle(row = {}) {
    return text(row.matched_library_title || row.program_title || row.title || row.imported_program_title || '');
  }

  function scheduleSeasonYear(schedule = {}) {
    const counts = new Map();
    (schedule.placements || []).forEach((placement) => {
      const date = parseDate(placement?.dateKey || placement?.date_key || '');
      if (!date) return;
      const season = seasonForDate(date);
      const year = date.getFullYear();
      if (!season || !year) return;
      const key = `${season}|${year}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    if (counts.size) {
      const [key] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
      const [season, year] = key.split('|');
      return { season, year: Number(year) };
    }
    const title = text(schedule.title || '');
    const titleSeason = SEASONS.find((season) => new RegExp(`\\b${season}\\b`, 'i').test(title)) || '';
    const titleYearMatch = title.match(/\b(20\d{2})\b/);
    if (titleSeason && titleYearMatch) return { season: titleSeason, year: Number(titleYearMatch[1]) };
    const start = parseDate(schedule.startDate || '');
    return { season: text(schedule.season || seasonForDate(start)), year: Number(schedule.year || start?.getFullYear() || 0) };
  }

  function importedDriveRange(row = {}) {
    const startDate = text(row?.drive_start_date || '').slice(0, 10);
    const endDate = text(row?.drive_end_date || '').slice(0, 10);
    const days = dateRangeDays(startDate, endDate);
    if (!days) return null;
    const airingDate = importedDateKey(row);
    if (airingDate && (airingDate < startDate || airingDate > endDate)) return null;
    return { startDate, endDate, days };
  }

  function scheduleOwnsImportedRow(schedule = {}, row = {}, toleranceDays = MAIN_SCHEDULE_TOLERANCE_DAYS) {
    const start = text(schedule.startDate || schedule.start_date || '');
    const end = text(schedule.endDate || schedule.end_date || start);
    const date = importedDateKey(row);
    if (!(start && end && date)) return false;
    if (date >= start && date <= end) return true;
    if (schedule?.reportOnly) return false;
    const expandedStart = shiftDateKey(start, -Math.abs(Number(toleranceDays || 0)));
    const expandedEnd = shiftDateKey(end, Math.abs(Number(toleranceDays || 0)));
    if (!(expandedStart && expandedEnd) || date < expandedStart || date > expandedEnd) return false;

    const drive = importedDriveRange(row);
    if (!drive) return true;
    if (rangesOverlap(drive.startDate, drive.endDate, start, end)) return true;
    if (drive.days <= REPORT_ONLY_EVENT_MAX_DAYS) return false;
    const startDifference = dateDistanceDays(drive.startDate, start);
    const endDifference = dateDistanceDays(drive.endDate, end);
    return Number.isFinite(startDifference) && Number.isFinite(endDifference)
      && startDifference <= Math.abs(Number(toleranceDays || 0))
      && endDifference <= Math.abs(Number(toleranceDays || 0));
  }

  function importedRowsForSchedule(schedule = {}, allRows = []) {
    const rows = Array.isArray(allRows) ? allRows : [];
    return rows.filter((row) => scheduleOwnsImportedRow(schedule, row));
  }

  function importedUseKey(row = {}) {
    return text(row.row_hash || row.id || `${importedDateKey(row)}|${importedStartMinutes(row) ?? ''}|${importedTitle(row)}|${row.dollars ?? row.contribution_amount ?? ''}`);
  }

  function placementStartMinutes(placement = {}) {
    const value = Number(placement.startMinutes ?? placement.start_minutes ?? placement.start);
    return Number.isFinite(value) ? value : null;
  }

  function libraryRuntimeMinutes(row = {}) {
    const seconds = Number(row.actual_runtime_seconds ?? row.runtime_seconds ?? row.actual_runtime);
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds / 60);
    const direct = Number(row.actual_runtime_minutes ?? row.runtime_minutes ?? row.length_minutes);
    if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
    const bucket = Number(row.length_bucket_minutes ?? row.lengthBucketMinutes ?? row.length_bucket);
    return Number.isFinite(bucket) && bucket > 0 ? bucket : null;
  }

  function placementDuration(placement = {}, lib = {}) {
    const explicit = Number(
      placement.lengthMinutes
      ?? placement.programMinutes
      ?? placement.program_minutes
      ?? placement.durationMinutes
      ?? placement.length_bucket_minutes
      ?? placement.lengthBucketMinutes
    );
    if (Number.isFinite(explicit) && explicit > 0) {
      return { minutes: explicit, source: 'schedule', missing: false };
    }
    const libraryMinutes = libraryRuntimeMinutes(lib);
    if (Number.isFinite(libraryMinutes) && libraryMinutes > 0) {
      return { minutes: libraryMinutes, source: 'library', missing: false };
    }
    return { minutes: 0, source: 'missing', missing: true };
  }

  function identityMatches(row = {}, placement = {}, lib = null) {
    const placementId = text(placement.programId || placement.program_id || lib?.id || '');
    const rowId = text(row.program_id || row.pledge_program_id || row.manual_match_program_id || '');
    if (placementId && rowId && row.match_method==='manual_library') return placementId===rowId;
    if (placementId && rowId && placementId === rowId) return true;
    const placementNola = nolaKey(lib?.nola_code || placement.nolaCode || placement.nola_code || placement.nola || '');
    const rowNola = nolaKey(row.nola_code || row.nola || row.program_nola || '');
    if (placementNola && rowNola && placementNola === rowNola) return true;
    const placementTitle = lookupKey(lib?.title || placement.programTitle || placement.program_title || placement.title || '');
    const rowTitle = lookupKey(row.matched_library_title || row.program_title || row.title || row.imported_program_title || '');
    return Boolean(placementTitle && rowTitle && placementTitle === rowTitle);
  }

  function importedRowForPlacement(placement = {}, used = new Set(), importedRows = [], indexes = {}) {
    const available = (importedRows || []).filter((row) => !used.has(importedUseKey(row))&&!explicitlyUnlinked(row));
    const hash = text(placement.sourceAiringHash || placement.source_airing_hash || '');
    if (hash) {
      const direct = available.find((row) => text(row.row_hash) === hash);
      if (direct && (direct.match_method!=='manual_library'||identityMatches(direct,placement,libraryForPlacement(placement,indexes)))) return direct;
    }
    const date = text(placement.dateKey || placement.date_key || '');
    if (!date) return null;
    const start = placementStartMinutes(placement);
    const lib = libraryForPlacement(placement, indexes);
    const sameDay = available.filter((row) => importedDateKey(row) === date);
    if (Number.isFinite(start)) {
      const exactTime = sameDay.filter((row) => importedStartMinutes(row) === start);
      const exactIdentity = exactTime.filter((row) => hash ? text(placement.programId||placement.program_id||lib?.id)&&text(row.manual_match_program_id||row.pledge_program_id||row.program_id)===text(placement.programId||placement.program_id||lib?.id) : identityMatches(row, placement, lib));
      if (exactIdentity.length === 1) return exactIdentity[0];
      if (exactIdentity.length > 1 || hash) return null;
      if (exactTime.length === 1 && exactTime[0].match_method!=='manual_library') return exactTime[0];
      if (exactTime.length > 1) return null;
    }
    if(hash)return null;
    const sameDayIdentity = sameDay.filter((row) => identityMatches(row, placement, lib));
    return sameDayIdentity.length === 1 ? sameDayIdentity[0] : null;
  }

  function staleLinkRecoveryPlan(schedule, placement, airings, indexes) {
    const blocked=(reason,candidates=[])=>({kind:'blocked',reason,candidates});
    if(!schedule||!placement||placement.isNonPledge||placement.isPlaceholder||placement.manualResultRecorded)return blocked('This is not an unresolved scheduled pledge airing.');
    const hash=text(placement.sourceAiringHash||placement.source_airing_hash),date=text(placement.dateKey||placement.date_key),start=placementStartMinutes(placement);
    const pid=text(placement.programId||placement.program_id),lib=indexes?.byId?.get(pid);
    if(!hash||!date||!Number.isInteger(start)||start<0||start>=1440||!lib)return blocked('The saved date, time or library identity needs correction first.');
    if((schedule.placements||[]).filter(p=>!p.isNonPledge&&text(p.dateKey||p.date_key)===date&&placementStartMinutes(p)===start).length!==1)return blocked('More than one calendar placement occupies this start time.');
    const rows=Array.isArray(airings)?airings:[];
    if(rows.some(row=>text(row.row_hash)===hash))return blocked('The source hash now exists; refresh checks before making another change.');
    const slot=rows.filter(row=>importedDateKey(row)===date&&importedStartMinutes(row)===start&&!isNonSpecificDataLabel(importedTitle(row)));
    const exact=slot.filter(row=>!explicitlyUnlinked(row)&&text(row.manual_match_program_id||row.pledge_program_id||row.program_id)===pid&&scheduleOwnsImportedRow(schedule,row));
    if(exact.length===1&&slot.length===1){
      const row=exact[0];
      if(!row.row_hash||(schedule.placements||[]).some(p=>p!==placement&&text(p.sourceAiringHash||p.source_airing_hash)===text(row.row_hash)))return blocked('The replacement source is already attached to another placement.');
      return {kind:'relink',row};
    }
    if(slot.length)return blocked('There is another imported result at this date/time. Review its title or airing time before restoring a row.',slot);
    const nearby=rows.filter(row=>importedDateKey(row)===date&&text(row.manual_match_program_id||row.pledge_program_id||row.program_id)===pid);
    if(nearby.length)return blocked('The same title already has a report result on this date at another time. Review the existing airing before restoring a row.',nearby);
    return {kind:'restore',library:lib,date,start,hash};
  }
  function staleZeroResolution(schedule, placement, airings, indexes, today=dateKey(new Date())) {
    const hash=text(placement?.sourceAiringHash||placement?.source_airing_hash||'');
    const date=text(placement?.dateKey||placement?.date_key||'');
    const start=placementStartMinutes(placement||{});
    const amount=placement?.importedBroadcastDollars;
    if(!hash||!date||!Number.isFinite(start)||!schedule?.endDate||schedule.endDate>=today||placement.isNonPledge||placement.isPlaceholder||amount==null||amount===''||Number(amount)!==0)return null;
    if(['importedPledges','importedBroadcastPledges','manualBroadcastDollars','manualPledgeCount','actualDollars','broadcastDollars','dollars','pledgeDollars','pledges','pledgeCount'].some(key=>placement[key]!=null&&placement[key]!==''&&Number(placement[key])!==0))return null;
    const rows=importedRowsForSchedule(schedule,airings);
    if(!rows.length||rows.some(row=>text(row.row_hash)===hash))return null;
    const sameSlot=rows.filter(row=>importedDateKey(row)===date&&importedStartMinutes(row)===start);
    const lib=libraryForPlacement(placement,indexes);
    const pid=text(placement.programId||placement.program_id||lib?.id);
    const exact=sameSlot.filter(row=>!explicitlyUnlinked(row)&&pid&&text(row.manual_match_program_id||row.pledge_program_id||row.program_id)===pid);
    if(exact.length===1&&sameSlot.length===1){
      const row=exact[0], replacement=text(row.row_hash);
      if(!replacement||Number(row.dollars??row.contribution_amount??0)!==0||Number(row.pledge_count||row.pledges||0)!==0)return null;
      if((schedule.placements||[]).some(p=>p!==placement&&(text(p.sourceAiringHash||p.source_airing_hash)===replacement||(!p.isNonPledge&&text(p.dateKey||p.date_key)===date&&placementStartMinutes(p)===start&&text(p.programId||p.program_id)===pid))))return null;
      return {kind:'relink',row};
    }
    if(sameSlot.length)return null;
    if(importedRowForPlacement({...placement,sourceAiringHash:'',source_airing_hash:''},new Set(),rows,indexes))return null;
    return {kind:'manual'};
  }
  function importedDateHasResults(date = '', importedRows = []) {
    const wanted = text(date);
    return Boolean(wanted && (importedRows || []).some((row) => importedDateKey(row) === wanted));
  }

  function placementResult(placement = {}, used = new Set(), importedRows = [], indexes = {}) {
    if (placement?.isNonPledge) return { known: false, dollars: 0, pledges: 0, source: 'non-pledge' };
    const imported = importedRowForPlacement(placement, used, importedRows, indexes);
    if (imported) {
      const usedKey = importedUseKey(imported);
      if (usedKey) used.add(usedKey);
      return {
        known: true,
        dollars: Number(imported.dollars ?? imported.contribution_amount ?? 0) || 0,
        pledges: Number(imported.pledge_count || imported.pledges || 0) || 0,
        source: 'report',
        importedRow: imported,
        actualDateKey: importedDateKey(imported),
        actualStartMinutes: importedStartMinutes(imported),
        actualTitle: importedTitle(imported)
      };
    }

    // Respect an explicitly recorded manual result and a reviewed missing-source
    // status. Do not let the old inferred-zero fallback override those decisions.
    if (placement?.manualResultRecorded) {
      return {known:true,dollars:Number(placement.manualBroadcastDollars||0)||0,pledges:Number(placement.manualPledgeCount||0)||0,source:'manual'};
    }
    const hash=text(placement.sourceAiringHash||placement.source_airing_hash||'');
    if(hash&&!(importedRows||[]).some(row=>text(row.row_hash)===hash))return {known:false,dollars:0,pledges:0,source:'stale-link'};
    const invalidated=hash&&(importedRows||[]).some(row=>text(row.row_hash)===hash&&(explicitlyUnlinked(row)||(row.match_method==='manual_library'&&!identityMatches(row,placement,libraryForPlacement(placement,indexes)))));
    if (invalidated||placement?.resultEvidenceStatus==='missing_report_row') return {known:false,dollars:0,pledges:0,source:'none'};

    // Preserve the legacy day-coverage policy for other historical placements.
    const date = text(placement.dateKey || placement.date_key || '');
    if (importedDateHasResults(date, importedRows)) {
      return { known: true, dollars: 0, pledges: 0, source: 'report-day-zero', implicitZero: true };
    }

    // Attached imported dollars remain a fallback only when no current imported
    // evidence is available for that fundraiser date.
    const attachedRaw = placement.importedBroadcastDollars;
    const attached = attachedRaw === '' || attachedRaw == null ? null : Number(attachedRaw);
    if (Number.isFinite(attached)) {
      return {
        known: true,
        dollars: attached,
        pledges: Number(placement.importedPledges || placement.importedBroadcastPledges || 0) || 0,
        source: 'attached-report'
      };
    }
    if (placement?.manualResultRecorded) {
      return {
        known: true,
        dollars: Number(placement.manualBroadcastDollars || 0) || 0,
        pledges: Number(placement.manualPledgeCount || 0) || 0,
        source: 'manual'
      };
    }
    return { known: false, dollars: 0, pledges: 0, source: 'none' };
  }

  function daypartLabel(minutes) {
    if (!Number.isFinite(Number(minutes))) return 'Unknown';
    const normalized = ((Number(minutes) % 1440) + 1440) % 1440;
    if (normalized >= 420 && normalized < 720) return 'Morning';
    if (normalized >= 720 && normalized < 1020) return 'Afternoon';
    if (normalized >= 1020 && normalized < 1200) return 'Early evening';
    if (normalized >= 1200 && normalized < 1350) return 'Prime';
    return 'Overnight';
  }

  function normalizeBoolean(value, fallback = false) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : fallback;
    const raw = text(value).toLowerCase();
    if (['true', 'yes', 'y', '1', 'live', 'live break', 'live-break', 'has live break', 'has live breaks'].includes(raw)) return true;
    if (['false', 'no', 'n', '0', 'none', 'not live', 'no live break', 'no live breaks'].includes(raw)) return false;
    return fallback;
  }

  function liveBreakFlag(placement = {}) {
    const objects = [placement, placement.meta, placement.flags, placement.scheduleFlags, placement.liveBreakMeta]
      .filter((value) => value && typeof value === 'object');
    const keys = [
      'liveBreakFlag', 'scheduleLiveBreakFlag', 'hasLiveBreakFlag', 'isLiveBreakFlag',
      'live_break_flag', 'schedule_live_break_flag', 'liveBreak', 'live_break',
      'liveBreaks', 'live_breaks', 'hasLiveBreak', 'has_live_break', 'isLiveBreak', 'is_live_break',
      'liveFlag', 'live_flag', 'liveEvent', 'live_event', 'isLiveEvent', 'is_live_event',
      'livePledgeFlag', 'live_pledge_flag'
    ];
    const noteKeys = ['liveBreakNotes', 'live_break_notes', 'liveBreakNote', 'live_break_note', 'liveNotes', 'live_notes'];
    for (const object of objects) {
      if (noteKeys.some((key) => text(object?.[key]))) return true;
      for (const key of keys) {
        if (normalizeBoolean(object?.[key], null) === true) return true;
      }
    }
    return false;
  }

  function normalizeBreakMode(value = '') {
    const raw = text(value).toLowerCase().replace(/[\s-]+/g, '_');
    if (['phones_staffed', 'phones', 'phone', 'staffed', 'phone_staffed'].includes(raw)) return 'phones_staffed';
    if (['web_only', 'web', 'online_only', 'webonly'].includes(raw)) return 'web_only';
    if (['live', 'live_break', 'live_breaks'].includes(raw)) return 'live';
    return '';
  }

  function breakModeForPlacement(placement = {}) {
    const objects = [placement, placement.meta, placement.flags, placement.scheduleFlags, placement.liveBreakMeta]
      .filter((value) => value && typeof value === 'object');
    const keys = ['breakMode', 'break_mode', 'pledgeBreakMode', 'pledge_break_mode', 'fundraisingMode', 'fundraising_mode', 'responseMode', 'response_mode'];
    for (const object of objects) {
      for (const key of keys) {
        const mode = normalizeBreakMode(object?.[key]);
        if (mode) return mode;
      }
    }
    return liveBreakFlag(placement) ? 'live' : '';
  }

  function breakModeLabel(value = '') {
    const mode = normalizeBreakMode(value);
    if (mode === 'live') return 'Live';
    if (mode === 'phones_staffed') return 'Phones staffed';
    if (mode === 'web_only') return 'Web-only';
    return '';
  }

  function addGroup(map, key, minutes, result, durationMissing = false) {
    const label = canonicalCategory(key);
    const groupKey = lookupKey(label) || label;
    if (!map.has(groupKey)) {
      map.set(groupKey, {
        key: label, minutes: 0, scheduled: 0, completed: 0, dollars: 0, pledges: 0,
        rateDollars: 0, ratePledges: 0, rateMinutes: 0, rateAirings: 0, missingDurationCount: 0, results: []
      });
    }
    const item = map.get(groupKey);
    item.minutes += Number(minutes || 0);
    item.scheduled += 1;
    if (durationMissing) item.missingDurationCount += 1;
    if (result.known) {
      item.completed += 1;
      item.dollars += Number(result.dollars || 0);
      item.pledges += Number(result.pledges || 0);
      item.results.push(Number(result.dollars || 0));
      if (!durationMissing && Number(minutes || 0) > 0) {
        item.rateDollars += Number(result.dollars || 0);
        item.ratePledges += Number(result.pledges || 0);
        item.rateMinutes += Number(minutes || 0);
        item.rateAirings += 1;
      }
    }
  }

  function normalizeUnmatchedImportedRow(row = {}, indexes = {}) {
    const lib = libraryForImportedRow(row, indexes) || {};
    const duration = placementDuration({}, lib);
    const startMinutes = importedStartMinutes(row);
    const title = importedTitle(row) || 'Unattributed Broadcast result';
    return {
      dateKey: importedDateKey(row),
      startMinutes,
      endMinutes: Number.isFinite(startMinutes) && duration.minutes > 0 ? startMinutes + duration.minutes : null,
      title,
      plannedTitle: '',
      topic: canonicalCategory(lib.topic_primary || row.topic_primary || row.topic || 'Unattributed', 'Unattributed'),
      secondary: canonicalCategory(lib.topic_secondary || row.topic_secondary || row.secondary_topic || 'Unspecified', 'Unspecified'),
      distributor: text(lib.distributor || row.distributor || 'Unknown') || 'Unknown',
      daypart: daypartLabel(startMinutes),
      minutes: duration.minutes,
      durationSource: duration.source,
      durationMissing: duration.missing,
      countsTowardScheduleMinutes: false,
      known: true,
      dollars: Number(row.dollars ?? row.contribution_amount ?? 0) || 0,
      pledges: Number(row.pledge_count || row.pledges || 0) || 0,
      source: 'report-unmatched',
      unmatchedImported: true,
      breakMode: '',
      liveBreak: false,
      rowHash: text(row.row_hash || ''),
      importedSourceTitle: text(row.imported_program_title || row.program_title || row.title || ''),
      importedMatchedTitle: text(row.matched_library_title || ''),
      importedNola: text(row.nola_code || row.nola || row.program_nola || ''),
      approvedReportOnly: explicitlyUnlinked(row)&&row.match_method==='approved_unlinked',
      approvedRegular: explicitlyUnlinked(row)&&row.match_method==='approved_unlinked'&&/^Confirmed regular programming/i.test(text(row.match_reason)),
      programId: text(lib.id || row.program_id || row.pledge_program_id || '')
    };
  }

  function analyzeSchedule(schedule = {}, allAirings = [], indexes = {}) {
    const used = new Set();
    const importedRows = importedRowsForSchedule(schedule, allAirings);
    const topics = new Map();
    const times = new Map();
    const placementRows = [];
    let scheduled = 0;
    let completed = 0;
    let scheduledMinutes = 0;
    let attributableDollars = 0;
    let attributablePledges = 0;
    let rateEligibleDollars = 0;
    let rateEligiblePledges = 0;
    let rateEligibleMinutes = 0;

    (schedule.placements || []).forEach((placement) => {
      if (placement?.isNonPledge) return;
      scheduled += 1;
      const scheduledTitle = text(placement.programTitle || placement.program_title || placement.title || '');
      const scheduledLib = libraryForPlacement(placement, indexes) || {};
      const result = placementResult(placement, used, importedRows, indexes);
      const importedLib = result.importedRow ? (libraryForImportedRow(result.importedRow, indexes) || {}) : {};
      const lib = Object.keys(importedLib).length ? importedLib : scheduledLib;
      const duration = placementDuration(placement, lib);
      const minutes = duration.minutes;
      scheduledMinutes += minutes;
      const scheduledStart = placementStartMinutes(placement);
      const startMinutes = Number.isFinite(result.actualStartMinutes) ? result.actualStartMinutes : scheduledStart;
      const resultDate = text(result.actualDateKey || placement.dateKey || placement.date_key || '');
      const displayTitle = result.source === 'report'
        ? text(result.actualTitle || lib.title || scheduledTitle || 'Untitled program')
        : text(scheduledTitle || lib.title || 'Untitled program');
      const topic = canonicalCategory(lib.topic_primary || result.importedRow?.topic_primary || result.importedRow?.topic || placement.topicPrimary || placement.topic_primary || 'Uncategorized');
      const secondary = canonicalCategory(lib.topic_secondary || result.importedRow?.topic_secondary || result.importedRow?.secondary_topic || placement.topicSecondary || placement.topic_secondary || 'Unspecified', 'Unspecified');
      const distributor = text(lib.distributor || placement.distributor || result.importedRow?.distributor || 'Unknown') || 'Unknown';

      if (result.known) {
        completed += 1;
        attributableDollars += Number(result.dollars || 0);
        attributablePledges += Number(result.pledges || 0);
        if (!duration.missing && minutes > 0) {
          rateEligibleDollars += Number(result.dollars || 0);
          rateEligiblePledges += Number(result.pledges || 0);
          rateEligibleMinutes += minutes;
        }
      }

      addGroup(topics, topic, minutes, result, duration.missing);
      const timeKey = Number.isFinite(startMinutes) ? Math.floor((((startMinutes % 1440) + 1440) % 1440) / 30) * 30 : null;
      addGroup(times, Number.isFinite(timeKey) ? String(timeKey) : 'Unknown', minutes, result, duration.missing);
      placementRows.push({
        dateKey: resultDate,
        startMinutes,
        endMinutes: Number.isFinite(startMinutes) && minutes > 0 ? startMinutes + minutes : null,
        title: displayTitle,
        plannedTitle: scheduledTitle,
        topic,
        secondary,
        distributor,
        daypart: daypartLabel(startMinutes),
        minutes,
        durationSource: duration.source,
        durationMissing: duration.missing,
        countsTowardScheduleMinutes: true,
        known: Boolean(result.known),
        dollars: Number(result.dollars || 0),
        pledges: Number(result.pledges || 0),
        source: result.source || 'none',
        breakMode: breakModeForPlacement(placement),
        liveBreak: breakModeForPlacement(placement) === 'live',
        programId: text(lib.id || placement.programId || placement.program_id || '')
      });
    });

    const unmatchedImportedRows = importedRows
      .filter((row) => {
        const key = importedUseKey(row);
        return Boolean(key && !used.has(key));
      })
      .map((row) => normalizeUnmatchedImportedRow(row, indexes));
    placementRows.push(...unmatchedImportedRows);
    placementRows.sort((a, b) => text(a.dateKey).localeCompare(text(b.dateKey)) || Number(a.startMinutes || 0) - Number(b.startMinutes || 0));

    const meta = schedule.meta || {};
    const reportedBroadcast = Number(meta.reportedBroadcastTotalDollars ?? meta.importedBroadcastTotalDollars ?? meta.importedProgramSpecificBroadcastTotalDollars);
    const importedBroadcast = importedRows.reduce((sum, row) => sum + (Number(row.dollars ?? row.contribution_amount ?? 0) || 0), 0);
    const importedPledges = importedRows.reduce((sum, row) => sum + (Number(row.pledge_count || row.pledges || 0) || 0), 0);
    const campaignAggregate=Number(meta.financialEvidence?.broadcastAggregate?.amount);
    const broadcastDollars = importedRows.length ? importedBroadcast : (Number.isFinite(campaignAggregate) ? campaignAggregate : (Number.isFinite(reportedBroadcast) ? reportedBroadcast : attributableDollars));
    const pledges = importedRows.length ? importedPledges : attributablePledges;
    const missingDurationRows = placementRows.filter((row) => row.durationMissing && !row.unmatchedImported);
    const onlineDollars = Number(schedule.onlineDollars || 0) || 0;
    const mailDollars = Number(schedule.mailDollars || 0) || 0;

    return {
      schedule,
      scheduled,
      completed,
      scheduledMinutes,
      attributableDollars,
      attributablePledges,
      rateEligibleDollars,
      rateEligiblePledges,
      rateEligibleMinutes,
      broadcastDollars,
      pledges,
      onlineDollars,
      mailDollars,
      onlineTracked: Boolean(schedule.onlineTracked),
      mailTracked: Boolean(schedule.mailTracked),
      topics,
      times,
      placementRows,
      importedRows,
      unmatchedImportedRows,
      missingDurationRows
    };
  }

  function dollarsPerHour(dollars, minutes) {
    return Number(minutes || 0) > 0 ? Number(dollars || 0) / (Number(minutes) / 60) : 0;
  }

  function pledgesPerHour(pledges, minutes) {
    return Number(minutes || 0) > 0 ? Number(pledges || 0) / (Number(minutes) / 60) : 0;
  }

  function dollarsPerPledge(dollars, pledges) {
    return Number(pledges || 0) > 0 ? Number(dollars || 0) / Number(pledges) : 0;
  }

  function median(values = []) {
    const sorted = (values || []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return 0;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function calendarDays(analysis = {}) {
    const buckets = new Map();
    (analysis.placementRows || []).forEach((row) => {
      if (!row.dateKey) return;
      if (!buckets.has(row.dateKey)) buckets.set(row.dateKey, []);
      buckets.get(row.dateKey).push(row);
    });
    return [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, rows]) => {
      const scheduledRows = rows.filter((row) => row.countsTowardScheduleMinutes !== false);
      const minutes = scheduledRows.reduce((sum, row) => sum + Number(row.minutes || 0), 0);
      const rateRows = scheduledRows.filter((row) => row.known && !row.durationMissing && Number(row.minutes) > 0);
      const rateMinutes = rateRows.reduce((sum, row) => sum + Number(row.minutes || 0), 0);
      const eligibleDollars = rateRows.reduce((sum, row) => sum + Number(row.dollars || 0), 0);
      const eligiblePledges = rateRows.reduce((sum, row) => sum + Number(row.pledges || 0), 0);
      const dollars = rows.reduce((sum, row) => sum + (row.known ? Number(row.dollars || 0) : 0), 0);
      const pledges = rows.reduce((sum, row) => sum + (row.known ? Number(row.pledges || 0) : 0), 0);
      const starts = scheduledRows.map((row) => Number(row.startMinutes)).filter(Number.isFinite);
      const ends = scheduledRows.map((row) => Number(row.endMinutes)).filter(Number.isFinite);
      const date = parseDate(key);
      return {
        dateKey: key,
        date,
        weekday: date ? date.toLocaleDateString(undefined, { weekday: 'long' }) : key,
        minutes,
        rateMinutes,
        dollars,
        pledges,
        dollarsPerHour: dollarsPerHour(eligibleDollars, rateMinutes),
        pledgesPerHour: pledgesPerHour(eligiblePledges, rateMinutes),
        startMinutes: starts.length ? Math.min(...starts) : null,
        endMinutes: ends.length ? Math.max(...ends) : null,
        missingDurationCount: scheduledRows.filter((row) => row.durationMissing).length
      };
    });
  }

  function firstSaturdayAnchor(analysis = {}) {
    const importedDates = (analysis.importedRows || []).map(importedDateKey).filter(Boolean);
    const placementDates = (analysis.placementRows || []).map((row) => row.dateKey).filter(Boolean);
    const candidates = [...new Set(importedDates.length ? importedDates : placementDates)].sort();
    const saturday = candidates.map(parseDate).find((date) => date && date.getDay() === 6);
    if (saturday) return saturday;
    const start = parseDate(analysis.schedule?.startDate);
    if (!start) return null;
    const end = parseDate(analysis.schedule?.endDate || analysis.schedule?.startDate);
    const next = new Date(start);
    while (next.getDay() !== 6) next.setDate(next.getDate() + 1);
    if (!end || next <= end) return next;
    const previous = new Date(start);
    while (previous.getDay() !== 6) previous.setDate(previous.getDate() - 1);
    return previous;
  }

  function firstSaturdaySeasonalOffsets(analyses = []) {
    const items = analyses.map((analysis) => ({ analysis, date: firstSaturdayAnchor(analysis) }));
    const seasonalDay = (date) => date
      ? Math.round(Date.UTC(2000, date.getMonth(), date.getDate()) / 86400000)
      : null;
    const valid = items.map((item) => seasonalDay(item.date)).filter(Number.isFinite);
    const earliest = valid.length ? Math.min(...valid) : 0;
    return items.map((item) => ({
      analysis: item.analysis,
      date: item.date,
      daysFromEarliest: Number.isFinite(seasonalDay(item.date)) ? seasonalDay(item.date) - earliest : 0
    }));
  }

  function fundraiserDayOffset(analysis = {}, row = {}) {
    const anchor = firstSaturdayAnchor(analysis);
    const date = parseDate(row.dateKey);
    return anchor && date ? Math.round((date - anchor) / 86400000) : null;
  }

  function ordinal(value) {
    const n = Number(value);
    if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
    if (n % 10 === 1) return `${n}st`;
    if (n % 10 === 2) return `${n}nd`;
    if (n % 10 === 3) return `${n}rd`;
    return `${n}th`;
  }

  function fundraiserDayLabel(offset) {
    const n = Number(offset);
    if (n === -1) return { title: 'Friday before', detail: 'Day -1 · pre-Saturday start' };
    if (!Number.isFinite(n)) return { title: 'Unknown day', detail: '' };
    const anchor = new Date(2026, 7, 8);
    anchor.setDate(anchor.getDate() + n);
    const weekday = anchor.toLocaleDateString(undefined, { weekday: 'long' });
    if (n >= 0) return { title: `${ordinal(Math.floor(n / 7) + 1)} ${weekday}`, detail: `Day +${n}` };
    return { title: weekday, detail: `Day ${n}` };
  }

  function alignedDailyRows(analyses = []) {
    const byAnalysis = analyses.map((analysis) => {
      const map = new Map();
      calendarDays(analysis).forEach((day) => {
        const offset = fundraiserDayOffset(analysis, day);
        if (Number.isFinite(offset)) map.set(offset, day);
      });
      return map;
    });
    const offsets = [...new Set(byAnalysis.flatMap((map) => [...map.keys()]))].filter((value) => value >= -1).sort((a, b) => a - b);
    return offsets.map((offset) => ({
      offset,
      label: fundraiserDayLabel(offset),
      days: byAnalysis.map((map) => map.get(offset) || null)
    })).filter((entry) => entry.days.some(Boolean));
  }

  function comparisonChannelPolicy(analyses = []) {
    return {
      includeOnline: analyses.length > 0 && analyses.every((analysis) => analysis.onlineTracked),
      includeMail: analyses.length > 0 && analyses.every((analysis) => analysis.mailTracked)
    };
  }

  function comparableTotal(analysis = {}, policy = {}) {
    return Number(analysis.broadcastDollars || 0)
      + (policy.includeOnline ? Number(analysis.onlineDollars || 0) : 0)
      + (policy.includeMail ? Number(analysis.mailDollars || 0) : 0);
  }

  function topicComparisonRows(analyses = []) {
    const keys = new Map();
    analyses.forEach((analysis) => {
      analysis.topics?.forEach((item, key) => {
        const norm = lookupKey(key);
        if (!keys.has(norm)) keys.set(norm, item.key || key);
      });
    });
    return [...keys.entries()].map(([norm, display]) => {
      const values = analyses.map((analysis) => {
        let item = null;
        analysis.topics?.forEach((candidate, key) => {
          if (!item && lookupKey(key) === norm) item = candidate;
        });
        item = item || {
          key: display, minutes: 0, scheduled: 0, completed: 0, dollars: 0, pledges: 0,
          rateDollars: 0, ratePledges: 0, rateMinutes: 0, rateAirings: 0, missingDurationCount: 0
        };
        const totalMinutes = Number(analysis.scheduledMinutes || 0);
        return {
          ...item,
          share: totalMinutes > 0 ? Number(item.minutes || 0) / totalMinutes : 0,
          dollarsPerHour: dollarsPerHour(item.rateDollars, item.rateMinutes),
          pledgesPerHour: pledgesPerHour(item.ratePledges, item.rateMinutes),
          dollarsPerPledge: dollarsPerPledge(item.dollars, item.pledges)
        };
      });
      return { key: canonicalCategory(display), values };
    }).sort((a, b) => {
      const aMinutes = a.values.reduce((sum, value) => sum + Number(value.minutes || 0), 0);
      const bMinutes = b.values.reduce((sum, value) => sum + Number(value.minutes || 0), 0);
      return bMinutes - aMinutes || a.key.localeCompare(b.key);
    });
  }

  function startTimePledgeBuckets(analysis = {}) {
    const map = new Map();
    (analysis.placementRows || []).forEach((row) => {
      if (!row.known || !Number.isFinite(Number(row.startMinutes))) return;
      const normalized = ((Number(row.startMinutes) % 1440) + 1440) % 1440;
      const bucket = Math.floor(normalized / 30) * 30;
      if (!map.has(bucket)) map.set(bucket, { startMinutes: bucket, pledges: 0, dollars: 0, airings: 0 });
      const item = map.get(bucket);
      item.pledges += Number(row.pledges || 0);
      item.dollars += Number(row.dollars || 0);
      item.airings += 1;
    });
    return [...map.values()].sort((a, b) => a.startMinutes - b.startMinutes);
  }

  function pledgeWeatherWindowForDate(dateValue, day = null) {
    const date = parseDate(dateValue);
    const dayNumber = date?.getDay();
    const startHour = dayNumber === 0 || dayNumber === 6 ? 15 : 17;
    const scheduledStart = Number(day?.startMinutes);
    const scheduledEnd = Number(day?.endMinutes);
    const derivedStart = Number.isFinite(scheduledStart) ? Math.max(0, Math.floor((scheduledStart % 1440) / 60)) : startHour;
    const derivedEnd = Number.isFinite(scheduledEnd) ? Math.min(24, Math.ceil((((scheduledEnd - 1) % 1440) + 1) / 60)) : 24;
    return { startHour: Math.min(startHour, derivedStart), endHourExclusive: Math.max(derivedEnd, startHour + 1) };
  }

  function programResultsRows(analysis = {}) {
    const groups = new Map();
    (analysis.placementRows || []).forEach((row) => {
      if (!row.known) return;
      const key = lookupKey(row.title || row.plannedTitle || 'Untitled program') || 'untitled';
      if (!groups.has(key)) {
        groups.set(key, {
          title: text(row.title || row.plannedTitle || 'Untitled program'),
          topic: canonicalCategory(row.topic),
          airings: 0,
          minutes: 0,
          durationValues: [],
          dollars: 0,
          pledges: 0,
          rateDollars: 0,
          rateMinutes: 0,
          missingDurationCount: 0
        });
      }
      const item = groups.get(key);
      item.airings += 1;
      item.dollars += Number(row.dollars || 0);
      item.pledges += Number(row.pledges || 0);
      if (row.durationMissing || !(Number(row.minutes) > 0)) {
        item.missingDurationCount += 1;
      } else {
        item.minutes += Number(row.minutes || 0);
        item.durationValues.push(Number(row.minutes || 0));
        item.rateDollars += Number(row.dollars || 0);
        item.rateMinutes += Number(row.minutes || 0);
      }
    });
    return [...groups.values()].map((item) => {
      const uniqueLengths = [...new Set(item.durationValues.map((value) => Math.round(value)))];
      return {
        ...item,
        lengthMinutes: uniqueLengths.length === 1 ? uniqueLengths[0] : null,
        lengthLabel: !item.durationValues.length ? 'Length missing' : uniqueLengths.length === 1 ? `${uniqueLengths[0]} min` : 'Varies',
        dollarsPerHour: dollarsPerHour(item.rateDollars, item.rateMinutes)
      };
    }).sort((a, b) => b.dollars - a.dollars || b.dollarsPerHour - a.dollarsPerHour || a.title.localeCompare(b.title));
  }

  function weekpartLabel(dateValue) {
    const date = parseDate(dateValue);
    if (!date) return 'Unknown';
    if (date.getDay() === 6) return 'Saturday';
    if (date.getDay() === 0) return 'Sunday';
    return 'Weekday';
  }

  function historicalRows(analyses = []) {
    const rows = [];
    analyses.forEach((analysis) => {
      (analysis.placementRows || []).forEach((row) => {
        if (!row.known) return;
        rows.push({
          ...row,
          fundraiserId: text(analysis.schedule?.id || analysis.schedule?.title),
          fundraiserTitle: text(analysis.schedule?.title),
          season: canonicalCategory(analysis.schedule?.season || seasonForDate(row.dateKey), 'Special events'),
          weekpart: weekpartLabel(row.dateKey),
          startBucket: Number.isFinite(Number(row.startMinutes))
            ? Math.floor(((((Number(row.startMinutes) % 1440) + 1440) % 1440) / 30)) * 30
            : null,
          breakType: row.unmatchedImported ? '' : breakModeLabel(row.breakMode || (row.liveBreak ? 'live' : ''))
        });
      });
    });
    return rows;
  }

  function historicalGroupValue(row, dimension) {
    switch (dimension) {
      case 'topic': return canonicalCategory(row.topic);
      case 'subtopic': return canonicalCategory(row.secondary, 'Unspecified');
      case 'season': return canonicalCategory(row.season, 'Special events');
      case 'startTime': return Number.isFinite(row.startBucket) ? String(row.startBucket) : '';
      case 'weekpart': return row.weekpart || 'Unknown';
      case 'daypart': return row.daypart || 'Unknown';
      case 'breakType': return row.breakType || '';
      case 'distributor': {
        const distributor = text(row.distributor || 'Unknown').toUpperCase();
        return distributor === 'EPS TV' ? 'EPS' : (distributor || 'UNKNOWN');
      }
      default: return '';
    }
  }

  function historicalSeasonRanking(analyses = [], options = {}) {
    const groups = new Map();
    (analyses || []).forEach((analysis) => {
      const key = canonicalCategory(analysis?.schedule?.season || seasonForDate(analysis?.schedule?.startDate), 'Special events');
      const normalized = lookupKey(key);
      if (!groups.has(normalized)) groups.set(normalized, { key, rates: [], rateAirings: 0, broadcastDollars: 0, fundraisers: new Set(), titles: new Set() });
      const scheduledRows = (analysis?.placementRows || []).filter((row) => row?.countsTowardScheduleMinutes !== false);
      const complete = scheduledRows.length > 0 && scheduledRows.every((row) => row?.known && !row?.durationMissing && Number(row?.minutes) > 0);
      if (!complete) return;
      const rateMinutes = Number(analysis?.scheduledMinutes || 0)
        || scheduledRows.reduce((sum, row) => sum + Number(row.minutes || 0), 0);
      const attributableDollars = scheduledRows.reduce((sum, row) => sum + Number(row.dollars || 0), 0);
      const rateDollars = Number(analysis?.broadcastDollars || 0) || attributableDollars;
      if (!(rateMinutes > 0)) return;
      const item = groups.get(normalized);
      item.rates.push(dollarsPerHour(rateDollars, rateMinutes));
      item.rateAirings += scheduledRows.length;
      item.broadcastDollars += Number(analysis?.broadcastDollars || rateDollars || 0);
      item.fundraisers.add(text(analysis?.schedule?.id || analysis?.schedule?.title));
      scheduledRows.forEach((row) => {
        const title = lookupKey(row?.title || row?.plannedTitle || '');
        if (title) item.titles.add(title);
      });
    });
    const minFundraisers = Number(options.minFundraisers ?? 1);
    return [...groups.values()].map((item) => ({
      key: item.key,
      airings: item.rateAirings,
      rateAirings: item.rateAirings,
      fundraisers: item.fundraisers.size,
      titles: item.titles.size,
      broadcastDollars: item.broadcastDollars,
      medianDollarsPerHour: median(item.rates),
      averageDollarsPerHour: item.rates.length ? item.rates.reduce((sum, value) => sum + value, 0) / item.rates.length : 0,
      minutes: 0,
      sufficient: item.fundraisers.size >= minFundraisers
    })).filter((item) => item.sufficient)
      .sort((a, b) => b.medianDollarsPerHour - a.medianDollarsPerHour || b.fundraisers - a.fundraisers || String(a.key).localeCompare(String(b.key)));
  }

  function historicalRanking(analyses = [], dimension, options = {}) {
    if (dimension === 'season') return historicalSeasonRanking(analyses, options);
    const groups = new Map();

    (analyses || []).forEach((analysis) => {
      const fundraiserId = text(analysis?.schedule?.id || analysis?.schedule?.title);
      const fundraiserTitle = text(analysis?.schedule?.title);
      const localGroups = new Map();

      (analysis?.placementRows || []).forEach((row) => {
        if (row?.countsTowardScheduleMinutes === false || row?.unmatchedImported) return;
        const enriched = {
          ...row,
          fundraiserId,
          fundraiserTitle,
          season: canonicalCategory(analysis?.schedule?.season || seasonForDate(row?.dateKey), 'Special events'),
          weekpart: weekpartLabel(row?.dateKey),
          startBucket: Number.isFinite(Number(row?.startMinutes))
            ? Math.floor(((((Number(row.startMinutes) % 1440) + 1440) % 1440) / 30)) * 30
            : null,
          breakType: breakModeLabel(row?.breakMode || (row?.liveBreak ? 'live' : ''))
        };
        const key = historicalGroupValue(enriched, dimension);
        if (!key) return;
        const normalized = dimension === 'startTime' ? key : lookupKey(key);
        if (!localGroups.has(normalized)) {
          localGroups.set(normalized, {
            key,
            airings: 0,
            totalDollars: 0,
            rateAirings: 0,
            rateDollars: 0,
            rateMinutes: 0,
            titles: new Set(),
            rateTitles: new Set(),
            complete: true
          });
        }
        const local = localGroups.get(normalized);
        local.airings += 1;
        if (row?.known) local.totalDollars += Number(row?.dollars || 0);
        const title = lookupKey(row?.title || row?.plannedTitle || '');
        if (title) local.titles.add(title);
        if (!row?.known || row?.durationMissing || !(Number(row?.minutes) > 0)) {
          local.complete = false;
          return;
        }
        local.rateAirings += 1;
        local.rateDollars += Number(row?.dollars || 0);
        local.rateMinutes += Number(row?.minutes || 0);
        if (title) local.rateTitles.add(title);
      });

      localGroups.forEach((local, normalized) => {
        if (!groups.has(normalized)) {
          groups.set(normalized, {
            key: local.key,
            airings: 0,
            rateAirings: 0,
            totalDollars: 0,
            rateDollars: 0,
            rateMinutes: 0,
            rates: [],
            fundraisers: new Set(),
            titles: new Set(),
            rateFundraisers: new Set(),
            rateTitles: new Set()
          });
        }
        const item = groups.get(normalized);
        item.airings += local.airings;
        item.totalDollars += local.totalDollars;
        item.fundraisers.add(fundraiserId);
        local.titles.forEach((title) => item.titles.add(title));
        if (!local.complete || !(local.rateMinutes > 0) || !local.rateAirings) return;
        item.rateAirings += local.rateAirings;
        item.rateDollars += local.rateDollars;
        item.rateMinutes += local.rateMinutes;
        item.rates.push(dollarsPerHour(local.rateDollars, local.rateMinutes));
        item.rateFundraisers.add(fundraiserId);
        local.rateTitles.forEach((title) => item.rateTitles.add(title));
      });
    });

    const defaultMinimums = dimension === 'startTime'
      ? { minAirings: 5, minFundraisers: 3, minTitles: 3 }
      : { minAirings: 3, minFundraisers: 2, minTitles: 1 };
    const minAirings = Number(options.minAirings ?? defaultMinimums.minAirings);
    const minFundraisers = Number(options.minFundraisers ?? defaultMinimums.minFundraisers);
    const minTitles = Number(options.minTitles ?? defaultMinimums.minTitles);

    return [...groups.values()].map((item) => ({
      key: item.key,
      airings: item.airings,
      rateAirings: item.rateAirings,
      fundraisers: item.rateFundraisers.size,
      titles: item.rateTitles.size,
      broadcastDollars: item.totalDollars,
      medianDollarsPerHour: median(item.rates),
      averageDollarsPerHour: item.rates.length ? item.rates.reduce((sum, value) => sum + value, 0) / item.rates.length : 0,
      minutes: item.rateMinutes,
      rateObservations: item.rates.length,
      sufficient: item.rateAirings >= minAirings && item.rateFundraisers.size >= minFundraisers && item.rateTitles.size >= minTitles
    })).filter((item) => item.sufficient)
      .sort((a, b) => b.medianDollarsPerHour - a.medianDollarsPerHour || b.fundraisers - a.fundraisers || b.rateAirings - a.rateAirings || String(a.key).localeCompare(String(b.key)));
  }

  function missingDurationPrograms(analyses = []) {
    const groups = new Map();
    analyses.forEach((analysis) => {
      (analysis.placementRows || []).forEach((row) => {
        if (!row.durationMissing) return;
        const title = text(row.title || row.plannedTitle || '');
        if (!title || lookupKey(title) === 'unattributed broadcast result') return;
        const key = lookupKey(title);
        if (!groups.has(key)) groups.set(key, { title, airings: 0, fundraisers: new Set(), dollars: 0 });
        const item = groups.get(key);
        item.airings += 1;
        item.fundraisers.add(text(analysis.schedule?.title || analysis.schedule?.id));
        if (row.known) item.dollars += Number(row.dollars || 0);
      });
    });
    return [...groups.values()].map((item) => ({
      title: item.title,
      airings: item.airings,
      fundraisers: item.fundraisers.size,
      dollars: item.dollars
    })).sort((a, b) => b.dollars - a.dollars || a.title.localeCompare(b.title));
  }

  function isNonSpecificDataLabel(value) {
    const key = lookupKey(value);
    const compact = key.replace(/\s+/g, '');
    return compact === 'nspl'
      || key === 'non specific'
      || key === 'non specific pledge'
      || key === 'non specific pledges'
      || key === 'non specific web pledge'
      || key === 'non specific web pledges';
  }

  function compactIdentityKey(value) {
    return text(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
  }

  function preflightAmbiguousIdentities(airings = [], library = []) {
    const byTitle = new Map();
    const byNola = new Map();
    (library || []).forEach((row) => {
      const titleKey = lookupKey(row?.title);
      const nola = compactIdentityKey(row?.nola_code);
      if (titleKey) {
        if (!byTitle.has(titleKey)) byTitle.set(titleKey, []);
        byTitle.get(titleKey).push(row);
      }
      if (nola) {
        if (!byNola.has(nola)) byNola.set(nola, []);
        byNola.get(nola).push(row);
      }
    });
    const groups = new Map();
    (airings || []).forEach((row) => {
      if(explicitlyUnlinked(row)&&row.match_method==='approved_unlinked')return;
      const explicitId = text(row?.pledge_program_id || row?.manual_match_program_id || row?.program_id || '');
      if (explicitId) return;
      const title = text(row?.matched_library_title || row?.program_title || row?.title || row?.imported_program_title || '');
      if (!title || isNonSpecificDataLabel(title)) return;
      const titleKey = lookupKey(title);
      const nola = compactIdentityKey(row?.nola_code || row?.nola || row?.program_nola || '');
      const nolaRows = nola ? (byNola.get(nola) || []) : [];
      const titleRows = titleKey ? (byTitle.get(titleKey) || []) : [];
      let candidates = [];
      if (nola && titleKey) {
        candidates = nolaRows.filter((candidate) => lookupKey(candidate?.title) === titleKey);
        if (!candidates.length) candidates = nolaRows;
      } else if (nola) candidates = nolaRows;
      else candidates = titleRows;
      if (candidates.length <= 1) return;
      const key = `${titleKey}|${nola}`;
      if (!groups.has(key)) groups.set(key, { title, nola, rows: 0, candidates: candidates.length, sampleDate: importedDateKey(row) });
      groups.get(key).rows += 1;
    });
    return [...groups.values()]
      .sort((a, b) => b.rows - a.rows || a.title.localeCompare(b.title))
      .map((item) => ({title:item.title,detail:`${item.nola?item.nola.toUpperCase()+' · ':''}${item.rows} imported row${item.rows===1?'':'s'} could map to ${item.candidates} Library records${item.sampleDate?'; sample '+item.sampleDate:''}`,repair:{type:'import-review'}}));
  }

  function preflightClockLabel(minutes) {
    const value = Number(minutes);
    if (!Number.isFinite(value)) return 'unknown time';
    const normalized = ((Math.round(value) % 1440) + 1440) % 1440;
    const hour24 = Math.floor(normalized / 60);
    const minute = normalized % 60;
    const suffix = hour24 >= 12 ? 'PM' : 'AM';
    const hour12 = hour24 % 12 || 12;
    return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
  }

  function preflightSavedPlacementDollars(placement = {}) {
    const imported = placement?.importedBroadcastDollars;
    if (imported !== '' && imported != null && Number.isFinite(Number(imported))) return Number(imported);
    if (placement?.manualResultRecorded && Number.isFinite(Number(placement?.manualBroadcastDollars))) return Number(placement.manualBroadcastDollars);
    return null;
  }

  function unmatchedReviewFingerprint(row = {}) {
    return JSON.stringify([text(row.rowHash||row.row_hash),text(row.dateKey||importedDateKey(row)),row.startMinutes??importedStartMinutes(row),text(row.importedSourceTitle||row.imported_program_title||row.title),text(row.programId||row.manual_match_program_id||row.program_id||row.pledge_program_id),Number(row.dollars??row.contribution_amount??0),Number(row.pledges??row.pledge_count??0)]);
  }

  function preflightUnmatchedDiagnostic(row = {}, analysis = {}, indexes = {}) {
    const importedTitle=text(row.importedSourceTitle||row.title||'Unidentified imported result');
    const resolvedTitle=text(row.title||importedTitle),date=text(row.dateKey||'');
    const start=row.startMinutes==null?NaN:Number(row.startMinutes);
    const dollars=Number(row.dollars||0),pledges=Number(row.pledges||0);
    const pid=text(row.programId||''),hash=text(row.rowHash||'');
    const schedule=analysis.schedule||{};
    const placements=(schedule.placements||[]).map(p=>{
      const lib=libraryForPlacement(p,indexes)||{};
      return {dateKey:text(p.dateKey||p.date_key),start:placementStartMinutes(p),title:text(lib.title||p.programTitle||p.title||'Untitled'),pid:text(p.programId||p.program_id||lib.id||''),regular:Boolean(p.isNonPledge),hash:text(p.sourceAiringHash||p.source_airing_hash||'')};
    });
    const identity=p=>pid&&p.pid ? pid===p.pid : Boolean(lookupKey(p.title)&&lookupKey(p.title)===lookupKey(resolvedTitle));
    const sameDay=placements.filter(p=>p.dateKey===date);
    const exact=sameDay.filter(p=>Number.isFinite(start)&&p.start===start);
    const sameTitle=sameDay.filter(identity);
    const exactIdentity=exact.filter(identity);
    const regular=exact.find(p=>p.regular&&(identity(p)||[resolvedTitle,importedTitle].some(title=>lookupKey(title)&&lookupKey(title)===lookupKey(p.title))));
    const tags=[],notes=[];
    const add=(tag,note)=>{tags.push(tag);notes.push(note);};
    if(regular) add('Regular programming','The matching calendar block is marked non-pledge; not a missing pledge placement.');
    else if(exactIdentity.length>1||(!exactIdentity.length&&sameTitle.length>1)||(!sameTitle.length&&exact.length>1)) add('Ambiguous schedule slot','Multiple relevant placements match the title or reported start time; review the correct airing.');
    else if(exactIdentity.length===1) add('Attachment needs review','The calendar has the same program and start time, but the report row was not attached.');
    else if(sameTitle.length===1) add('Air time differs','Same program scheduled at '+preflightClockLabel(sameTitle[0].start)+'; report says '+(Number.isFinite(start)?preflightClockLabel(start):'unknown time')+'.');
    else if(exact.length===1) add('Different program at reported time','Calendar contains “'+exact[0].title+'” at this time; report says “'+importedTitle+'”.');
    else if(!sameDay.length) add('No saved schedule on date','No calendar placement exists on this date.');
    else add('Not on saved schedule',pid?'The Program Library title is matched, but no scheduled pledge placement exists at the reported start time. This could be routine programming, an omitted airing, or a report error.':'No matching title or placement at the reported start time. This could be routine programming, an omitted airing, or a report error.');
    if(!pid) add('Unlinked library title','The imported result has no confirmed Program Library identity.');
    const fingerprint=unmatchedReviewFingerprint(row);
    const review=hash?schedule.meta?.preflightAiringReviews?.[hash]:null;
    const approved=Boolean(row.approvedReportOnly);
    const reviewed=approved||Boolean(review&&review.fingerprint===fingerprint&&['regular','report-only'].includes(review.disposition));
    const disposition=approved?(row.approvedRegular?'regular':'report-only'):(reviewed?review.disposition:'');
    const classification=reviewed?(disposition==='regular'?'Confirmed regular programming':'Confirmed report-only result'):regular?'Matching regular programming':'';
    return {title:resolvedTitle,programId:pid,mismatchTypes:tags,
      detail:`${schedule.title||'Fundraiser'} · imported ${date||'unknown date'}${Number.isFinite(start)?' '+preflightClockLabel(start):''} · $${dollars.toFixed(2)} · ${pledges} pledge${pledges===1?'':'s'} · ${notes.join(' · ')}${reviewed?' · '+classification:''}`,
      imported:{title:importedTitle,dateKey:date,startMinutes:Number.isFinite(start)?start:null,dollars,pledges},
      review:{scheduleId:text(schedule.id),rowHash:hash,fingerprint,reviewed,classification,regular:Boolean(regular),disposition}};
  }

  function uncoveredImportedGroups(schedules = [], airings = []) {
    const authoritativeSchedules = (schedules || []).filter((schedule) => !schedule?.reportOnly && text(schedule?.startDate || schedule?.start_date || '') && text(schedule?.endDate || schedule?.end_date || schedule?.startDate || schedule?.start_date || ''));
    const uncovered = (airings || []).map((row) => ({ row, dateKey: importedDateKey(row) }))
      .filter((entry) => entry.dateKey && !authoritativeSchedules.some((schedule) => scheduleOwnsImportedRow(schedule, entry.row)));
    if (!uncovered.length) return [];

    const explicitGroups = new Map();
    const loose = [];
    uncovered.forEach((entry) => {
      const drive = importedDriveRange(entry.row);
      if (drive) {
        const key = `${drive.startDate}|${drive.endDate}`;
        if (!explicitGroups.has(key)) explicitGroups.set(key, { startDate: drive.startDate, endDate: drive.endDate, rows: [], source: 'imported drive dates' });
        explicitGroups.get(key).rows.push(entry.row);
        return;
      }
      loose.push(entry);
    });

    loose.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
    const looseGroups = [];
    loose.forEach((entry) => {
      const previous = looseGroups[looseGroups.length - 1];
      const gap = previous ? dateDistanceDays(previous.endDate, entry.dateKey) : null;
      if (!previous || !Number.isFinite(gap) || gap > 1) {
        looseGroups.push({ startDate: entry.dateKey, endDate: entry.dateKey, rows: [entry.row], source: 'uncovered air dates' });
      } else {
        previous.endDate = entry.dateKey;
        previous.rows.push(entry.row);
      }
    });

    return [...explicitGroups.values(), ...looseGroups]
      .map((group) => ({ ...group, spanDays: dateRangeDays(group.startDate, group.endDate) }))
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
  }

  function importedGroupStats(group = {}) {
    const rows = group.rows || [];
    return {
      rows,
      dollars: rows.reduce((sum, row) => sum + (Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0), 0),
      pledges: rows.reduce((sum, row) => sum + (Number(row?.pledge_count || row?.pledges || 0) || 0), 0),
      distinctDates: [...new Set(rows.map(importedDateKey).filter(Boolean))].sort()
    };
  }

  function reportOnlySchedulesFromAirings(schedules = [], airings = [], indexes = {}) {
    return uncoveredImportedGroups(schedules, airings)
      .filter((group) => group.spanDays > 0 && group.spanDays <= REPORT_ONLY_EVENT_MAX_DAYS)
      .map((group) => {
        const stats = importedGroupStats(group);
        const placements = stats.rows.map((row, index) => {
          const sourceTitle = importedTitle(row);
          if (isNonSpecificDataLabel(sourceTitle)) return null;
          const lib = libraryForImportedRow(row, indexes);
          if (!lib) return null;
          const date = importedDateKey(row);
          const startMinutes = importedStartMinutes(row);
          if (!date || !Number.isFinite(startMinutes)) return null;
          const minutes = libraryRuntimeMinutes(lib);
          const sourceHash = text(row?.row_hash || row?.id || '');
          return {
            id: `report-only-${sourceHash || `${date}-${startMinutes}-${text(lib.id || index)}`}`,
            programId: text(lib.id || row?.program_id || row?.pledge_program_id || ''),
            programTitle: text(lib.title || sourceTitle || 'Untitled program'),
            dateKey: date,
            startMinutes,
            ...(Number.isFinite(minutes) && minutes > 0 ? { endMinutes: startMinutes + minutes, lengthMinutes: minutes } : {}),
            importedFromReport: true,
            reportOnlySynthetic: true,
            sourceAiringHash: text(row?.row_hash || ''),
            sourceName: text(row?.source_file_name || ''),
            nolaCode: text(lib.nola_code || row?.nola_code || '')
          };
        }).filter(Boolean).sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.startMinutes - b.startMinutes || a.programTitle.localeCompare(b.programTitle));
        const start = parseDate(group.startDate);
        const rangeLabel = group.startDate === group.endDate ? group.startDate : `${group.startDate}–${group.endDate}`;
        return {
          id: `report-only:${group.startDate}:${group.endDate}`,
          title: `Imported-only special event · ${rangeLabel}`,
          startDate: group.startDate,
          endDate: group.endDate,
          createdAt: '',
          updatedAt: '',
          placements,
          onlineDollars: 0,
          mailDollars: 0,
          goalDollars: 0,
          onlineTracked: false,
          mailTracked: false,
          onlineTrackedExplicit: true,
          mailTrackedExplicit: true,
          reportOnly: true,
          duplicateRangeCount: 1,
          meta: {
            reportOnly: true,
            importedOnly: true,
            sourceRange: `${group.startDate}|${group.endDate}`,
            source: group.source,
            importedRowCount: stats.rows.length,
            reportedBroadcastTotalDollars: stats.dollars
          },
          season: seasonForDate(group.startDate),
          year: start?.getFullYear() || 0
        };
      });
  }

  function preflightImportedCoverageFindings(schedules = [], airings = []) {
    const scheduleWindows = (schedules || []).filter((schedule) => !schedule?.reportOnly).map((schedule) => ({
      schedule,
      startDate: text(schedule?.startDate || schedule?.start_date || ''),
      endDate: text(schedule?.endDate || schedule?.end_date || schedule?.startDate || schedule?.start_date || '')
    })).filter((item) => item.startDate && item.endDate);

    return uncoveredImportedGroups(schedules, airings)
      .filter((group) => group.spanDays > REPORT_ONLY_EVENT_MAX_DAYS)
      .map((group) => {
        const stats = importedGroupStats(group);
        const start = parseDate(group.startDate);
        const identity = { season: seasonForDate(start), year: start?.getFullYear() || 0 };
        const sameSeason = scheduleWindows.filter((window) => {
          const scheduleIdentity = scheduleSeasonYear(window.schedule || {});
          return identity.season && identity.year
            && scheduleIdentity.season === identity.season
            && Number(scheduleIdentity.year) === Number(identity.year);
        });
        const nearby = sameSeason.length
          ? ` · saved ${identity.season} ${identity.year} window${sameSeason.length === 1 ? '' : 's'}: ${sameSeason.map((window) => `${window.startDate}–${window.endDate}`).join(', ')}`
          : '';
        const rangeLabel = group.startDate === group.endDate ? group.startDate : `${group.startDate}–${group.endDate}`;
        return {
          title: group.startDate === group.endDate ? 'Uncovered pledge date' : 'Uncovered pledge period',
          programId: '',
          mismatchTypes: ['Missing fundraiser schedule'],
          detail: `${rangeLabel} · ${stats.rows.length} imported row${stats.rows.length === 1 ? '' : 's'} on ${stats.distinctDates.length} air date${stats.distinctDates.length === 1 ? '' : 's'} · $${stats.dollars.toFixed(2)} Broadcast · ${stats.pledges} pledge${stats.pledges === 1 ? '' : 's'} · no manual Scheduler fundraiser owns this multi-day imported period within the ±${MAIN_SCHEDULE_TOLERANCE_DAYS}-day boundary tolerance · range source: ${group.source}${nearby}`,
          repair: {
            type: 'create-missing-schedule',
            startDate: group.startDate,
            endDate: group.endDate,
            rowCount: stats.rows.length,
            dollars: stats.dollars,
            pledges: stats.pledges
          }
        };
      });
  }

  function preflightReportOnlyEventFindings(schedules = [], airings = []) {
    return uncoveredImportedGroups(schedules, airings)
      .filter((group) => group.spanDays > 0 && group.spanDays <= REPORT_ONLY_EVENT_MAX_DAYS)
      .map((group) => {
        const stats = importedGroupStats(group);
        const rangeLabel = group.startDate === group.endDate ? group.startDate : `${group.startDate}–${group.endDate}`;
        return {
          title: 'Imported-only special pledge event',
          programId: '',
          mismatchTypes: ['Report-only special event'],
          detail: `${rangeLabel} · ${stats.rows.length} imported row${stats.rows.length === 1 ? '' : 's'} on ${stats.distinctDates.length} air date${stats.distinctDates.length === 1 ? '' : 's'} · $${stats.dollars.toFixed(2)} Broadcast · ${stats.pledges} pledge${stats.pledges === 1 ? '' : 's'} · treated as a standalone imported-only special event; no manual Scheduler fundraiser is required · range source: ${group.source}`
        };
      });
  }

  function dataHealthReport(schedules = [], analyses = [], airings = [], library = []) {
    const checks = [];
    const add = (id, label, severity, summary, details = [], countOverride = null) => {
      const count = countOverride === null ? details.length : Number(countOverride || 0);
      checks.push({ id, label, severity, summary, count, details });
    };

    const reportOnlyEvents = preflightReportOnlyEventFindings(schedules, airings);
    add('report-only-events', 'Single-day imported-only pledge events', 'info', reportOnlyEvents.length ? 'An isolated single-day pledge event without a manual Scheduler fundraiser remains informational. Two-day and longer uncovered pledge periods use the missing-schedule repair flow so they can become real Scheduler records.' : 'No imported-only single-day pledge events were detected.', reportOnlyEvents);

    const scheduleCoverage = preflightImportedCoverageFindings(schedules, airings);
    add('schedule-coverage', 'Fundraiser schedule coverage', 'fail', scheduleCoverage.length ? `Multi-day imported pledge activity exists that is not owned by a manual fundraiser schedule within the ±${MAIN_SCHEDULE_TOLERANCE_DAYS}-day boundary tolerance. Use schedule repair to create the missing fundraiser record before treating downstream program mismatches as independent title/date problems.` : `Every multi-day imported fundraiser is owned by a Scheduler period within the ±${MAIN_SCHEDULE_TOLERANCE_DAYS}-day boundary tolerance; isolated single-day imported events remain informational.`, scheduleCoverage);

    const resultOwnership = [];
    (analyses || []).forEach((analysis) => {
      const schedule = analysis?.schedule || {};
      const start = text(schedule.startDate || schedule.start_date || '');
      const end = text(schedule.endDate || schedule.end_date || '');
      if (!(start && end)) return;
      const expectedRows = importedRowsForSchedule(schedule, airings);
      const expectedKeys = new Set(expectedRows.map(importedUseKey).filter(Boolean));
      const attachedRows = analysis?.importedRows || [];
      const attachedKeys = new Set(attachedRows.map(importedUseKey).filter(Boolean));
      const missingRows = expectedRows.filter((row) => !attachedKeys.has(importedUseKey(row)));
      const extraRows = attachedRows.filter((row) => !expectedKeys.has(importedUseKey(row)));
      const expectedDollars = expectedRows.reduce((sum, row) => sum + (Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0), 0);
      const attachedDollars = attachedRows.reduce((sum, row) => sum + (Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0), 0);
      if (!missingRows.length && !extraRows.length && Math.abs(attachedDollars - expectedDollars) <= 0.01) return;
      resultOwnership.push({
        title: text(schedule.title || 'Fundraiser'),
        programId: '',
        repair: {type:'schedule-review',scheduleId:schedule.id},
        mismatchTypes: ['Fundraiser result attachment problem'],
        detail: `${start}–${end} · ${expectedRows.length} owned imported rows / $${expectedDollars.toFixed(2)} Broadcast vs ${attachedRows.length} attached rows / $${attachedDollars.toFixed(2)} · ${missingRows.length} omitted · ${extraRows.length} not owned by this fundraiser`
      });
    });
    add('result-ownership', 'Fundraiser result attachment', 'fail', resultOwnership.length ? 'Imported pledge results owned by a fundraiser are missing from, or incorrectly attached to, that fundraiser analysis.' : 'Every imported result owned by a fundraiser is attached to that fundraiser analysis.', resultOwnership);

    const multipleOwnership = [];
    (airings || []).forEach((row) => {
      const owners = (schedules || []).filter((schedule) => scheduleOwnsImportedRow(schedule, row));
      if (owners.length <= 1) return;
      const dollars = Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0;
      multipleOwnership.push({
        title: importedTitle(row) || 'Imported result',
        programId: text(row?.pledge_program_id || row?.manual_match_program_id || row?.program_id || ''),
        repair: {type:'ownership-review',scheduleIds:owners.map(s=>s.id),dateKey:importedDateKey(row)},
        mismatchTypes: ['Multiple fundraiser ownership'],
        detail: `${importedDateKey(row) || 'unknown date'}${Number.isFinite(importedStartMinutes(row)) ? ` ${preflightClockLabel(importedStartMinutes(row))}` : ''} · $${dollars.toFixed(2)} · claimed by ${owners.map((schedule) => `${schedule.title || 'Fundraiser'} (${text(schedule.startDate || schedule.start_date || '?')}–${text(schedule.endDate || schedule.end_date || '?')})`).join('; ')}`
      });
    });
    add('multiple-fundraiser-ownership', 'Cross-fundraiser result ownership', 'fail', multipleOwnership.length ? 'At least one imported result is being claimed by more than one fundraiser period. Resolve the overlapping/tolerance ambiguity before trusting aggregate fundraiser comparisons.' : 'No imported result is claimed by more than one fundraiser period.', multipleOwnership);

    const reconciliation = [];
    (analyses || []).forEach((analysis) => {
      if (!(analysis?.importedRows || []).length) return;
      const imported = (analysis.importedRows || []).reduce((sum, row) => sum + (Number(row?.dollars ?? row?.contribution_amount ?? 0) || 0), 0);
      const represented = (analysis.placementRows || []).reduce((sum, row) => sum + (row?.known && row.source!=='manual' ? Number(row?.dollars || 0) : 0), 0);
      const difference = represented - imported;
      if (Math.abs(difference) > 0.01) {
        reconciliation.push({
          title: text(analysis.schedule?.title || 'Fundraiser'),
          programId: '',
          repair: {type:'schedule-review',scheduleId:analysis.schedule?.id},
          mismatchTypes: ['Dollar mismatch'],
          detail: `Imported Broadcast $${imported.toFixed(2)} vs analyzed $${represented.toFixed(2)} · difference $${difference.toFixed(2)}`
        });
      }
    });
    add('broadcast-reconciliation', 'Broadcast reconciliation', 'fail', reconciliation.length ? 'Imported Broadcast totals do not fully reconcile to the analyzed result rows.' : 'Imported Broadcast totals reconcile to the analyzed result rows.', reconciliation);

    const unknownResults = [];
    (analyses || []).forEach((analysis) => {
      (analysis?.placementRows || []).forEach((row) => {
        if (row?.countsTowardScheduleMinutes === false || row?.known || row?.source==='stale-link') return;
        unknownResults.push({
          title: text(row?.title || row?.plannedTitle || 'Untitled program'),
          programId: text(row?.programId || ''),
          repair: {type:'manual-result',scheduleId:analysis.schedule?.id,dateKey:row.dateKey,startMinutes:row.startMinutes,programId:row.programId},
          mismatchTypes: ['Unknown result'],
          detail: `${analysis.schedule?.title || 'Fundraiser'} · ${row?.dateKey || 'unknown date'}${Number.isFinite(Number(row?.startMinutes)) ? ` ${preflightClockLabel(row.startMinutes)}` : ''} · no Broadcast result is recorded for this scheduled pledge airing`
        });
      });
    });
    add('unknown-results', 'Unknown scheduled program results', 'fail', unknownResults.length ? 'Scheduled pledge airings exist without a known Broadcast result. Resolve them before trusting fundraiser $/hour analytics.' : 'Every scheduled pledge airing in completed fundraiser history has a known Broadcast result, including explicit $0 results.', unknownResults);

    const missingDurations = [];
    (analyses || []).forEach((analysis) => {
      (analysis?.missingDurationRows || []).forEach((row) => {
        if ([row?.title, row?.plannedTitle, row?.topic].some(isNonSpecificDataLabel)) return;
        missingDurations.push({
          title: text(row?.title || row?.plannedTitle || 'Untitled program'),
          programId: text(row?.programId || ''),
          repair: {type:'duration-review',scheduleId:analysis.schedule?.id,dateKey:row.dateKey,startMinutes:row.startMinutes,programId:row.programId},
          detail: `${analysis.schedule?.title || 'Fundraiser'} · ${row?.dateKey || 'unknown date'}`
        });
      });
    });
    add('missing-duration', 'Missing program durations', 'fail', missingDurations.length ? 'Programs without a saved schedule length or reliable Program Library runtime are excluded from $/hour analytics.' : 'Every scheduled program used by the reports has a usable duration.', missingDurations);

    const unmatchedPrograms = [];
    const reviewedPrograms = [];
    const unmatchedStartTimes = new Map();
    const healthIndexes = buildLibraryIndexes(library);
    let nonSpecificRows = 0;
    let nonSpecificDollars = 0;
    (analyses || []).forEach((analysis) => {
      (analysis?.unmatchedImportedRows || []).forEach((row) => {
        if ([row?.title, row?.plannedTitle, row?.topic].some(isNonSpecificDataLabel)) {
          nonSpecificRows += 1;
          nonSpecificDollars += Number(row?.dollars || 0);
          return;
        }
        const diagnostic = preflightUnmatchedDiagnostic(row, analysis, healthIndexes);
        if (diagnostic.review.reviewed || diagnostic.review.regular) { reviewedPrograms.push(diagnostic); return; }
        unmatchedPrograms.push(diagnostic);
        const start = diagnostic.imported.startMinutes == null ? NaN : Number(diagnostic.imported.startMinutes);
        const bucket = Number.isFinite(start)
          ? Math.floor(((((start % 1440) + 1440) % 1440) / 30)) * 30
          : null;
        const key = Number.isFinite(bucket) ? String(bucket) : 'unknown';
        if (!unmatchedStartTimes.has(key)) {
          unmatchedStartTimes.set(key, {
            startMinutes: Number.isFinite(bucket) ? bucket : null,
            label: Number.isFinite(bucket) ? preflightClockLabel(bucket) : 'Unknown time',
            count: 0
          });
        }
        unmatchedStartTimes.get(key).count += 1;
      });
    });
    add('unmatched-imported', 'Unmatched imported program results', 'fail', unmatchedPrograms.length
      ? 'Imported program results remain that cannot be assigned confidently to a saved schedule placement. Their dollars remain in fundraiser totals, but these rows are excluded from historical start-time performance.'
      : 'No unresolved imported program results remain. Reviewed report-only results and routine programming are listed separately.', unmatchedPrograms);
    checks[checks.length - 1].startTimeBreakdown = [...unmatchedStartTimes.values()]
      .sort((a, b) => (Number.isFinite(a.startMinutes) ? a.startMinutes : 99999) - (Number.isFinite(b.startMinutes) ? b.startMinutes : 99999));

    add('reviewed-imported','Reviewed / regular imported results','info','These results remain in fundraiser totals, but are not attributed to pledge timeslots. Reviewed decisions can be reopened.',reviewedPrograms);

    const duplicateRanges = (schedules || [])
      .filter((schedule) => !schedule?.reportOnly && Number(schedule?.duplicateRangeCount || 1) > 1)
      .map((schedule) => ({title:schedule.title||'Fundraiser',detail:`${schedule.startDate||'?'}–${schedule.endDate||'?'} · ${schedule.duplicateRangeCount} records share this date range`,repair:{type:'duplicate-review',scheduleId:schedule.id,startDate:schedule.startDate,endDate:schedule.endDate}}));
    add('duplicate-ranges', 'Duplicate fundraiser date ranges', 'fail', duplicateRanges.length ? 'Multiple saved fundraiser records share an identical date range; analytics keeps the preferred record and suppresses the others.' : 'No duplicate fundraiser date ranges were detected.', duplicateRanges);

    const airingHashes = new Set((airings || []).map((row) => text(row?.row_hash)).filter(Boolean));
    const staleHashes = [];
    const staleIndexes=buildLibraryIndexes(library);
    (schedules || []).forEach((schedule) => {
      (schedule?.placements || []).forEach((placement) => {
        const hash = text(placement?.sourceAiringHash || placement?.source_airing_hash || '');
        if (!hash || airingHashes.has(hash)) return;
        const zeroFix=staleZeroResolution(schedule,placement,airings,staleIndexes);
        const recovery=staleLinkRecoveryPlan(schedule,placement,airings,staleIndexes);
        staleHashes.push({
          title: text(placement?.programTitle || placement?.program_title || placement?.title || 'Untitled program'),
          programId: text(placement?.programId || placement?.program_id || ''),
          repair: {type:'stale-link',scheduleId:schedule.id,placementId:placement.id,rowHash:hash,dateKey:placement.dateKey,startMinutes:placement.startMinutes,programId:text(placement.programId||placement.program_id),zeroFix:zeroFix?.kind||'',recoveryKind:recovery.kind,recoveryReason:recovery.reason||'',savedDollars:placement.importedBroadcastDollars==null||placement.importedBroadcastDollars===''?null:Number(placement.importedBroadcastDollars)},
          detail: `${schedule.title || 'Fundraiser'} · ${text(placement?.dateKey || placement?.date_key || '?')} · saved result ${placement.importedBroadcastDollars==null||placement.importedBroadcastDollars===''?'unknown':'$'+Number(placement.importedBroadcastDollars).toFixed(2)}`
        });
      });
    });
    add('stale-hashes', 'Stale imported-airing links', staleHashes.some(item=>item.repair.savedDollars!==0)?'fail':'warn', staleHashes.length ? 'Saved placements reference imported row hashes that are no longer present. Current reports can often rematch by date/time/identity, but these links should be reviewed.' : 'No saved imported-airing hashes point to missing rows.', staleHashes);

    const ambiguousIdentities = preflightAmbiguousIdentities(airings, library);
    add('ambiguous-identities', 'Potential ambiguous imported identities', 'warn', ambiguousIdentities.length ? 'Some imported rows without an explicit Program Library ID have more than one plausible Library record.' : 'No multi-candidate imported identities were detected among rows lacking an explicit Library ID.', ambiguousIdentities);

    const channelTracking = [];
    const trackingToday = dateKey(new Date());
    (schedules || []).forEach((schedule) => {
      // A future fundraiser has no financial reporting obligation yet.
      if (text(schedule?.startDate || schedule?.start_date) > trackingToday) return;
      if (!schedule?.reportOnly && !schedule?.onlineTrackedExplicit && Number(schedule?.onlineDollars || 0) === 0) channelTracking.push({title:schedule.title||'Fundraiser',detail:'Online tracking is not explicitly recorded; $0 cannot distinguish tracked-zero from not tracked.',repair:{type:'channel-tracking',scheduleId:schedule.id,channel:'online'}});
      if (!schedule?.reportOnly && !schedule?.mailTrackedExplicit && Number(schedule?.mailDollars || 0) === 0) channelTracking.push({title:schedule.title||'Fundraiser',detail:'Mail tracking is not explicitly recorded; $0 cannot distinguish tracked-zero from not tracked.',repair:{type:'channel-tracking',scheduleId:schedule.id,channel:'mail'}});
    });
    add('channel-tracking', 'Online/Mail tracking state', 'warn', channelTracking.length ? 'Some historical fundraiser records rely on inferred channel tracking state.' : 'Online and Mail tracking checks have passed for fundraisers that have begun. Future fundraisers are excluded.', channelTracking);

    const splitForWeekpart = (weekpart) => (analyses || []).map((analysis) => ({
      ...analysis,
      placementRows: (analysis?.placementRows || []).filter((row) => {
        const date = parseDate(row?.dateKey);
        if (!date) return false;
        if (weekpart === 'Saturday') return date.getDay() === 6;
        if (weekpart === 'Sunday') return date.getDay() === 0;
        return date.getDay() >= 1 && date.getDay() <= 5;
      })
    }));
    const coverage = ['Weekday', 'Saturday', 'Sunday'].map((weekpart) => ({
      weekpart,
      slots: historicalRanking(splitForWeekpart(weekpart), 'startTime').length
    }));
    add('start-time-coverage', 'Historical start-time sample coverage', 'info', 'Qualifying 30-minute start slots use the same 5-airing / 3-fundraiser / 3-title evidence rule as Historical Analytics.', coverage.map((item) => `${item.weekpart}: ${item.slots} qualifying start slot${item.slots === 1 ? '' : 's'}`), coverage.reduce((sum, item) => sum + item.slots, 0));

    add('non-specific', 'Non-Specific Pledges', 'info', 'Non-Specific Pledges are a legitimate giving category, not an attribution error; they have no program airtime or $/hour.', [`${nonSpecificRows} imported row${nonSpecificRows === 1 ? '' : 's'} · $${nonSpecificDollars.toFixed(2)} Broadcast`], nonSpecificRows);

    const failures = checks.filter((check) => check.severity === 'fail' && check.count > 0).length;
    const warnings = checks.filter((check) => check.severity === 'warn' && check.count > 0).length;
    const savedAnalyses = (analyses || []).filter((analysis) => !analysis?.schedule?.reportOnly);
    return {
      status: failures ? 'review' : 'pass',
      failures,
      warnings,
      checks,
      metrics: {
        fundraisers: (schedules || []).filter((schedule) => !schedule?.reportOnly).length,
        reportOnlyEvents: reportOnlyEvents.length,
        importedRows: (airings || []).length,
        libraryPrograms: (library || []).length,
        scheduledAirings: savedAnalyses.reduce((sum, analysis) => sum + Number(analysis?.scheduled || 0), 0)
      }
    };
  }

  return {
    SEASONS,
    MAIN_SCHEDULE_TOLERANCE_DAYS,
    REPORT_ONLY_EVENT_MAX_DAYS,
    text,
    lookupKey,
    canonicalCategory,
    parseDate,
    dateKey,
    seasonForDate,
    normalizeSchedule,
    prepareSchedules,
    buildLibraryIndexes,
    canonicalizeImportedAirings,
    importedDateKey,
    importedStartMinutes,
    importedTitle,
    scheduleOwnsImportedRow,
    reportOnlySchedulesFromAirings,
    libraryRuntimeMinutes,
    placementDuration,
    placementResult,
    staleZeroResolution,
    staleLinkRecoveryPlan,
    analyzeSchedule,
    dollarsPerHour,
    pledgesPerHour,
    dollarsPerPledge,
    median,
    calendarDays,
    firstSaturdayAnchor,
    firstSaturdaySeasonalOffsets,
    fundraiserDayOffset,
    fundraiserDayLabel,
    alignedDailyRows,
    comparisonChannelPolicy,
    comparableTotal,
    topicComparisonRows,
    startTimePledgeBuckets,
    pledgeWeatherWindowForDate,
    programResultsRows,
    historicalRows,
    historicalRanking,
    missingDurationPrograms,
    dataHealthReport,
    unmatchedReviewFingerprint
  };
});
