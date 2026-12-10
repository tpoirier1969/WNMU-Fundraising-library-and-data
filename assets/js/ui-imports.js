
(() => {
  const App = window.PledgeLib;
  const { state, utils, derive } = App;
  const { els, setNotice } = App.dom;

  const IMPORT_MATCH_RULES_STORAGE_KEY = App.constants.IMPORT_MATCH_RULES_STORAGE_KEY || 'wnmuPledgeImportMatchRulesV1';
  const IMPORT_REPORT_TOTALS_STORAGE_KEY = App.constants.IMPORT_REPORT_TOTALS_STORAGE_KEY || 'wnmuPledgeImportReportTotalsV1';
  const IMPORTED_FUNDRAISER_CLUSTER_GAP_DAYS = 14;
  let libraryProgramOptionsCacheSource = null;
  let libraryProgramOptionsCacheSignature = '';
  let libraryProgramOptionsBaseCache = null;
  const libraryProgramOptionsByNeedle = new Map();
  let deferredImportRenderTimer = null;
  let deferredImportIdleHandle = null;

  function imp() { return state.imports; }
  function escape(value) { return utils.escapeHtml(utils.toDisplayText(value)); }
  function cssEscape(value = '') {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value || ''));
    return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function fileKeyForMeta(file, explicitIndex = 0) {
    const raw = `${utils.normalizeText(file?.name || '')}|${Number(file?.size || 0)}|${Number(file?.lastModified || 0)}|${explicitIndex}`;
    return utils.makeId ? `file-${Math.abs(hashText(raw))}` : raw;
  }

  function fileSummaryByKey(fileKey = '') {
    return imp().fileSummaries.find((item) => item.fileKey === fileKey) || null;
  }

  function importTitleKey(title = '') {
    return utils.normalizeLookupKey(title || '');
  }

  function importStationKey(station = '') {
    return utils.normalizeLookupKey(station || '') || '*';
  }

  function isNonSpecificTitle(title = '') {
    return utils.isNonSpecificTitle(title);
  }

  function isNonSpecificNola(nola = '') {
    return utils.isNonSpecificNola(nola);
  }

  function isNonSpecificRow(row = {}) {
    return utils.isNonSpecificRow(row);
  }

  function isImportMatched(row) {
    if (!row || row.match_method === 'ignored') return false;
    if (isNonSpecificRow(row)) return true;
    if (row.match_method==='approved_unlinked'&&!row.program_id&&!row.pledge_program_id&&!row.manual_match_program_id) return true;
    return Boolean(String(row.program_id || row.pledge_program_id || '').trim());
  }

  function getMatchedRows() {
    return imp().airingsRows.filter((row) => isImportMatched(row));
  }

  function getUnmatchedRows() {
    return imp().airingsRows.filter((row) => !isImportMatched(row));
  }

  function sumRowDollars(rows = []) {
    return (Array.isArray(rows) ? rows : []).reduce((sum, row) => sum + (Number(row?.dollars || 0) || 0), 0);
  }

  function getUnmatchedDollarTotal() {
    return sumRowDollars(getUnmatchedRows());
  }

  function getImportableRows() {
    return (imp().airingsRows || []).filter((row) => isImportMatched(row));
  }

  function getQuarantinedRows() {
    return (imp().airingsRows || []).filter((row) => !isImportMatched(row));
  }

  function getQuarantinedDollarTotal() {
    return sumRowDollars(getQuarantinedRows());
  }

  function getStoredAliasRules() {
    return Array.isArray(imp().aliasRules) ? imp().aliasRules : [];
  }

  function saveStoredAliasRules(rules = []) {
    imp().aliasRules = Array.isArray(rules) ? rules : [];
    utils.storageSet(IMPORT_MATCH_RULES_STORAGE_KEY, imp().aliasRules);
  }

  function aliasRuleTimestamp(rule = {}) {
    const stamp = Date.parse(rule.updatedAt || rule.updated_at || rule.createdAt || rule.created_at || '');
    return Number.isFinite(stamp) ? stamp : 0;
  }

  function mergeAliasRuleSets(...ruleSets) {
    const merged = new Map();
    ruleSets.flat().forEach((rule) => {
      if (!rule || rule.active === false) return;
      const importedTitle = utils.normalizeText(rule.importedTitle || '');
      const targetProgramId = String(rule.targetProgramId || '').trim();
      if (!importedTitle || !targetProgramId) return;
      const key = aliasRuleKey(rule.station || '', importedTitle, rule.importedNola || rule.nola_code || '');
      const current = merged.get(key);
      if (!current || aliasRuleTimestamp(rule) >= aliasRuleTimestamp(current)) merged.set(key, rule);
    });
    return [...merged.values()];
  }

  function historicalImportedNola(row = {}) {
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

  function historicalAliasRulesFromAirings(rows = []) {
    const latestByRule = new Map();
    const addRule = ({ station = '', importedTitle = '', importedNola = '', targetProgramId = '', matchScope = 'title', updatedAt = '', stamp = 0 } = {}) => {
      const title = utils.normalizeText(importedTitle || '');
      const targetId = String(targetProgramId || '').trim();
      if (!title || !targetId) return;
      const targetProgram = importLibraryRows().find((candidate) => String(derive.programId(candidate) || '').trim() === targetId) || null;
      if (!targetProgram) return;
      const nola = matchScope === 'title_nola' ? utils.normalizeText(importedNola || '') : '';
      const rule = {
        id: `history:${importStationKey(station)}:${importTitleKey(title)}:${importNolaCodeKey(nola)}:${targetId}`,
        station: utils.normalizeText(station || ''),
        importedTitle: title,
        importedTitleKey: importTitleKey(title),
        importedCompactTitleKey: compactImportTitleKey(title, nola),
        importedNola: nola,
        importedNolaKey: importNolaCodeKey(nola),
        targetProgramId: targetId,
        targetProgramTitle: derive.title(targetProgram) || title,
        targetProgramNola: derive.nola(targetProgram) || '',
        matchScope,
        active: true,
        updatedAt: updatedAt || ''
      };
      const key = aliasRuleKey(rule.station, rule.importedTitle, rule.importedNola);
      const current = latestByRule.get(key);
      if (!current || stamp >= current.stamp) latestByRule.set(key, { stamp, rule });
    };

    (Array.isArray(rows) ? rows : []).forEach((row, index) => {
      const method = String(row?.match_method || '').trim().toLowerCase();
      if (method !== 'manual_library') return;
      const importedTitle = utils.normalizeText(row?.imported_program_title || '');
      const targetProgramId = String(utils.firstNonEmpty(row?.program_id, row?.pledge_program_id, '') || '').trim();
      if (!importedTitle || !targetProgramId) return;
      const station = utils.normalizeText(row?.station || '');
      const importedNola = historicalImportedNola(row);
      const updatedAt = utils.normalizeText(utils.firstNonEmpty(row?.updated_at, row?.created_at, row?.imported_at, row?.aired_at, '') || '');
      const parsedStamp = Date.parse(updatedAt);
      const stamp = Number.isFinite(parsedStamp) ? parsedStamp : index + 1;
      if (importedNola) addRule({ station, importedTitle, importedNola, targetProgramId, matchScope: 'title_nola', updatedAt, stamp });
      if (!new Set(['nature','nova','frontline','great performances','masterpiece','american experience']).has(importTitleKey(importedTitle))) addRule({ station, importedTitle, targetProgramId, matchScope: 'title', updatedAt, stamp });
    });

    return [...latestByRule.values()].map((entry) => entry.rule);
  }

  async function loadRememberedAliasRules() {
    const localRules = (utils.storageGet(IMPORT_MATCH_RULES_STORAGE_KEY, []) || [])
      .filter((rule) => !String(rule?.id || '').startsWith('history:'));
    let historicalRules = [];
    try {
      const historicalRows = App.data.fetchImportedMatchMemoryRows
        ? await App.data.fetchImportedMatchMemoryRows()
        : await App.data.fetchImportedAirings();
      historicalRules = historicalAliasRulesFromAirings(historicalRows);
    } catch (error) {
      console.warn('Could not refresh remembered import matches from Supabase. Browser memory remains available.', error);
    }
    const merged = mergeAliasRuleSets(historicalRules, localRules);
    saveStoredAliasRules(merged);
    return merged;
  }

  function importNolaCodeKey(value = '') {
    if (typeof utils.nolaCodeKey === 'function') return utils.nolaCodeKey(value);
    return utils.normalizeText(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  }

  function isReportOnlyProgramCode(value = '') {
    const key = importNolaCodeKey(value);
    return Boolean(key && /^\d{3,}$/.test(key));
  }

  function libraryNolaForImport(value = '') {
    const text = utils.normalizeText(value || '');
    if (!text || isReportOnlyProgramCode(text)) return '';
    return text;
  }

  function importedSourceCodeForRow(row = {}) {
    const explicitReportCode = utils.normalizeText(row.source_report_code || row.imported_report_code || '');
    if (explicitReportCode) return explicitReportCode;
    const importedNola = utils.normalizeText(row.imported_nola_code || '');
    if (importedNola) return importedNola;
    const nola = utils.normalizeText(row.nola_code || row.nola || row.program_nola || '');
    if (isReportOnlyProgramCode(nola)) return nola;
    return nola;
  }

  function importedSourceCodeLabel(row = {}) {
    const code = importedSourceCodeForRow(row);
    if (!code) return 'No imported code';
    return isReportOnlyProgramCode(code) ? `Report program ID ${code}` : `Imported NOLA ${code}`;
  }

  function libraryNolaForProgramId(programId = '') {
    const id = String(programId || '').trim();
    if (!id) return '';
    const row = importLibraryRows().find((candidate) => String(derive.programId(candidate) || '') === id);
    return row ? (derive.nola(row) || '') : '';
  }

  function escapeRegExp(value = '') {
    return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function broadImportedTitle(title = '') {
    const key = importTitleKey(title);
    if (!key) return true;
    const broad = new Set(['great performances', 'masterpiece', 'nova', 'nature', 'frontline', 'american experience', 'pbs newshour']);
    if (broad.has(key)) return true;
    return titleTokens(title).length <= 2 && key.length < 22;
  }

  function aliasRuleKey(station = '', importedTitle = '', importedNola = '') {
    return `${importStationKey(station)}|${importTitleKey(importedTitle)}|${importNolaCodeKey(importedNola)}`;
  }

  function legacyAliasRuleKey(station = '', importedTitle = '') {
    return `${importStationKey(station)}|${importTitleKey(importedTitle)}|`;
  }

  function compactAliasRuleKey(station = '', importedTitle = '', importedNola = '') {
    return `${importStationKey(station)}|${compactImportTitleKey(importedTitle, importedNola)}|`;
  }

  function ruleMatchesStation(rule = {}, station = '') {
    const wanted = importStationKey(station);
    const stored = importStationKey(rule.station || '');
    return stored === wanted || stored === '*';
  }

  function findAliasRuleForRow(row = {}) {
    const importedTitle = row.imported_program_title || row.program_title || row.title;
    const importedNola = row.nola_code || row.nola || row.program_nola || '';
    const rules = getStoredAliasRules().filter((rule) => rule && rule.active !== false && ruleMatchesStation(rule, row.station || ''));
    const exactKey = aliasRuleKey(row.station, importedTitle, importedNola);
    const exact = rules.find((rule) => aliasRuleKey(rule.station, rule.importedTitle, rule.importedNola || rule.nola_code || '') === exactKey);
    if (exact) return exact;

    const importedTitleOnlyKey = importTitleKey(importedTitle);
    if (new Set(['nature','nova','frontline','great performances','masterpiece','american experience']).has(importedTitleOnlyKey)) return null;
    const titleOnly = rules.find((rule) => importTitleKey(rule.importedTitle) === importedTitleOnlyKey);
    if (titleOnly) return titleOnly;

    const importedCompactKey = compactImportTitleKey(importedTitle, importedNola);
    return rules.find((rule) => {
      const storedCompact = rule.importedCompactTitleKey || compactImportTitleKey(rule.importedTitle, rule.importedNola || rule.nola_code || '');
      return storedCompact && storedCompact === importedCompactKey;
    }) || null;
  }

  function upsertAliasRule(rules, rule) {
    const nextKey = aliasRuleKey(rule.station, rule.importedTitle, rule.importedNola || '');
    const existingIndex = rules.findIndex((item) => aliasRuleKey(item.station, item.importedTitle, item.importedNola || item.nola_code || '') === nextKey);
    if (existingIndex >= 0) rule.id = rules[existingIndex].id || rule.id;
    if (existingIndex >= 0) rules.splice(existingIndex, 1, rule);
    else rules.push(rule);
    return rule;
  }

  function storeAliasRule({ station = '', importedTitle = '', importedNola = '', targetProgram = null }) {
    if (!targetProgram || !importedTitle) return null;
    const rules = getStoredAliasRules().slice();
    const updatedAt = new Date().toISOString();
    const baseRule = {
      station,
      importedTitle,
      importedTitleKey: importTitleKey(importedTitle),
      importedCompactTitleKey: compactImportTitleKey(importedTitle, importedNola),
      targetProgramId: String(derive.programId(targetProgram) || '').trim(),
      targetProgramTitle: derive.title(targetProgram) || importedTitle,
      targetProgramNola: derive.nola(targetProgram) || '',
      active: true,
      updatedAt
    };
    const stored = [];
    if (utils.normalizeText(importedNola || '')) {
      stored.push(upsertAliasRule(rules, {
        ...baseRule,
        id: utils.makeId('importrule'),
        matchScope: 'title_nola',
        importedNola: utils.normalizeText(importedNola || ''),
        importedNolaKey: importNolaCodeKey(importedNola || '')
      }));
    }
    if (!new Set(['nature','nova','frontline','great performances','masterpiece','american experience']).has(importTitleKey(importedTitle))) stored.push(upsertAliasRule(rules, {
      ...baseRule,
      id: utils.makeId('importrule'),
      matchScope: 'title',
      importedNola: '',
      importedNolaKey: ''
    }));
    saveStoredAliasRules(rules);
    return stored[stored.length - 1] || null;
  }

  function storedReportTotals() {
    return imp().reportTotalsByFile && typeof imp().reportTotalsByFile === 'object' ? imp().reportTotalsByFile : {};
  }

  function saveStoredReportTotals(nextMap = {}) {
    imp().reportTotalsByFile = { ...nextMap };
    utils.storageSet(IMPORT_REPORT_TOTALS_STORAGE_KEY, imp().reportTotalsByFile);
  }

  function getMatchReason(row) {
    if (!row) return '';
    if (row.match_method === 'approved_unlinked') return 'Reviewed — retain as report-only, outside program performance';
    if (row.match_method === 'manual_library') return 'Matched manually in import review';
    if (row.match_method === 'manual_unlinked') return row.match_reason || 'Library match unlinked manually; choose the correct title';
    if (row.match_method === 'saved_title_rule') return 'Matched from a saved “always equals this” rule';
    if (row.match_method === 'program_id') return row.match_reason || 'Matched by imported report program ID';
    if (row.match_method === 'title_exact') return 'Matched by exact imported title';
    if (row.match_method === 'title_clean_exact') return 'Matched by cleaned imported title';
    if (row.match_method === 'title_fuzzy') return row.match_reason || 'Auto-matched by strong title similarity';
    if (row.match_method === 'suggested_title') return row.match_reason || 'Suggested title match needs review';
    if (row.match_method === 'non_specific') return 'Non-specific broadcast row';
    if (row.match_method === 'ignored') return row.match_reason || 'Ignored during import review';
    return row.match_reason || 'No pledge-library match yet';
  }

  function optionRankForNeed(entry = {}, unmatchedNeedle = '') {
    const wanted = utils.normalizeLookupKey(unmatchedNeedle);
    if (!wanted) return { score: 99, tie: entry.sortLabel || entry.label || '' };
    const titleKey = entry.titleKey || '';
    const nolaKey = entry.nolaKey || '';
    if (titleKey === wanted || nolaKey === wanted) return { score: 0, tie: entry.sortLabel || entry.label || '' };
    if (titleKey.startsWith(wanted)) return { score: 1, tie: entry.sortLabel || entry.label || '' };
    if (wanted.length >= 4 && titleKey.includes(wanted)) return { score: 2, tie: entry.sortLabel || entry.label || '' };
    const wantedPrefix = wanted.slice(0, Math.min(10, wanted.length));
    if (wantedPrefix && titleKey.startsWith(wantedPrefix)) return { score: 3, tie: entry.sortLabel || entry.label || '' };
    if (wantedPrefix && titleKey.includes(wantedPrefix)) return { score: 4, tie: entry.sortLabel || entry.label || '' };
    return { score: 99, tie: entry.sortLabel || entry.label || '' };
  }

  function clearLibraryProgramOptionsCache() {
    libraryProgramOptionsCacheSource = null;
    libraryProgramOptionsCacheSignature = '';
    libraryProgramOptionsBaseCache = null;
    libraryProgramOptionsByNeedle.clear();
  }

  let importCanonicalRows = null;
  async function refreshImportCanonicalRows() {
    if (!state.client) return;
    const rows=await App.data.fetchAllRows(App.constants.BASE_TABLE);
    if (!Array.isArray(rows)||!rows.length) throw Error('The complete Program Library could not be loaded. Refresh pledge titles before reviewing.');
    importCanonicalRows=rows;
    clearLibraryProgramOptionsCache();
  }
  function importLibraryRows() {
    if (importCanonicalRows) return importCanonicalRows;
    const rows = new Map();
    for (const row of [...(state.rawRows || []), ...(state.baseRows || [])]) {
      const id = String(derive.programId(row) || '').trim();
      if (id) rows.set(id,row);
    }
    return [...rows.values()];
  }

  function getLibraryProgramOptionsBase() {
    const sourceRows = importLibraryRows();
    const signature = JSON.stringify(sourceRows.map(row=>[derive.programId(row),derive.title(row),derive.nola(row)]));
    if (libraryProgramOptionsBaseCache && libraryProgramOptionsCacheSignature === signature) {
      return libraryProgramOptionsBaseCache;
    }
    const seen = new Set();
    libraryProgramOptionsCacheSource = sourceRows;
    libraryProgramOptionsCacheSignature = signature;
    libraryProgramOptionsByNeedle.clear();
    libraryProgramOptionsBaseCache = sourceRows.map((row) => {
      const value = String(derive.programId(row) || '');
      if (!value || seen.has(value)) return null;
      seen.add(value);
      const title = derive.title(row) || 'Untitled program';
      const nola = derive.nola(row);
      return {
        value,
        label: nola ? `${title} (${nola})` : title,
        sortLabel: `${title} ${nola || ''}`.trim().toLowerCase(),
        titleKey: utils.normalizeLookupKey(title),
        nolaKey: importNolaCodeKey(nola)
      };
    }).filter(Boolean);
    return libraryProgramOptionsBaseCache;
  }

  function buildLibraryProgramOptions(unmatchedNeedle = '') {
    const needleKey = utils.normalizeLookupKey(unmatchedNeedle || '');
    const cacheKey = needleKey || '*';
    if (libraryProgramOptionsByNeedle.has(cacheKey)) return libraryProgramOptionsByNeedle.get(cacheKey);
    const options = getLibraryProgramOptionsBase().slice();
    options.sort((a, b) => {
      const ar = optionRankForNeed(a, needleKey);
      const br = optionRankForNeed(b, needleKey);
      if (ar.score != br.score) return ar.score - br.score;
      return ar.tie.localeCompare(br.tie);
    });
    libraryProgramOptionsByNeedle.set(cacheKey, options);
    return options;
  }


  function existingUnlinkedReason(row) {
    const title = utils.normalizeText(row?.program_title || row?.title || row?.imported_program_title);
    const nola = utils.normalizeText(row?.nola_code);
    if (!title && !nola) return 'Missing program title and NOLA';
    if (!title) return 'Missing imported title';
    if (!nola) return 'Missing NOLA';
    return 'No library link on imported airing';
  }

  function normalizeExistingUnlinkedRow(row = {}) {
    const normalized = {
      row_hash: String(row.row_hash || ''),
      imported_program_title: isNonSpecificRow(row)
        ? utils.canonicalNonSpecificTitle()
        : (utils.normalizeText(row.imported_program_title || row.program_title || row.title) || '—'),
      nola_code: isNonSpecificRow(row)
        ? utils.canonicalNonSpecificNola()
        : (utils.normalizeText(row.nola_code) || '—'),
      air_date: utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '—',
      air_time: utils.normalizeText(row.air_time) || '—',
      dollars: Number.isFinite(Number(row.dollars)) ? Number(row.dollars) : null,
      source_file_name: utils.normalizeText(row.source_file_name) || '—',
      match_reason: existingUnlinkedReason(row),
      approved_unlinked: Boolean(row.approved_unlinked || row.review_status === 'approved_unlinked' || row.match_method === 'approved_unlinked'),
      is_non_specific: Boolean(
        row.is_non_specific
        || String(row.review_status || '').toLowerCase() === 'non_specific'
        || String(row.match_method || '').toLowerCase() === 'non_specific'
        || isNonSpecificRow(row)
      ),
      raw: row
    };
    return normalized;
  }

  function setStatus(text, type = '') {
    if (!els.importStatus) return;
    els.importStatus.textContent = text;
    els.importStatus.className = 'list-summary';
    if (type) els.importStatus.classList.add(type);
  }

  function setStatusPill(text, adminOnly = false) {
    if (!els.importStatusPill) return;
    els.importStatusPill.textContent = text;
    els.importStatusPill.classList.toggle('import-pill-admin-only', adminOnly);
  }

  function setResultBanner(text = '', type = '') {
    if (!els.importResultBanner) return;
    if (!text) {
      els.importResultBanner.textContent = '';
      els.importResultBanner.className = 'import-result-banner hidden';
      return;
    }
    els.importResultBanner.textContent = text;
    els.importResultBanner.className = 'import-result-banner';
    if (type) els.importResultBanner.classList.add(type);
  }

  function detectDelimiter(text) {
    const sample = String(text || '').split(/\r?\n/).slice(0, 6).join('\n');
    const counts = [
      { delimiter: '\t', score: (sample.match(/\t/g) || []).length, label: 'TSV' },
      { delimiter: ',', score: (sample.match(/,/g) || []).length, label: 'CSV' },
      { delimiter: ';', score: (sample.match(/;/g) || []).length, label: 'Semicolon' },
      { delimiter: '|', score: (sample.match(/\|/g) || []).length, label: 'Pipe' }
    ].sort((a, b) => b.score - a.score);
    return counts[0]?.score ? counts[0] : { delimiter: ',', label: 'CSV' };
  }

  function parseCsvRows(text, delimiter) {
    const rows = [];
    let cell = '';
    let row = [];
    let inQuotes = false;
    const src = String(text || '');
    for (let i = 0; i < src.length; i += 1) {
      const char = src[i];
      const next = src[i + 1];
      if (char === '"') {
        if (inQuotes && next === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
        continue;
      }
      if (!inQuotes && char === delimiter) {
        row.push(cell);
        cell = '';
        continue;
      }
      if (!inQuotes && (char === '\n' || char === '\r')) {
        if (char === '\r' && next === '\n') i += 1;
        row.push(cell);
        if (row.some((value) => utils.normalizeText(value))) rows.push(row);
        row = [];
        cell = '';
        continue;
      }
      cell += char;
    }
    row.push(cell);
    if (row.some((value) => utils.normalizeText(value))) rows.push(row);
    return rows;
  }

  function looksLikeHeaderRow(cells = []) {
    const tokens = (Array.isArray(cells) ? cells : []).map((value) => keyify(value));
    const exactHeaderMatches = tokens.filter((token) => ['station', 'air_date', 'air_time', 'program_title', 'program_name', 'nola', 'dollars', 'pledges', 'program_minutes', 'sustainers'].includes(token)).length;
    return exactHeaderMatches >= 4;
  }

  function looksLikeLegacyBreakDataRow(cells = []) {
    if (!cells.length) return false;
    const station = utils.normalizeText(cells[0]);
    const airDate = utils.normalizeText(cells[1]);
    const nola = utils.normalizeText(cells[3]);
    const title = utils.normalizeText(cells[4]);
    return Boolean(station && airDate && nola && title && /^(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{6,8})$/.test(airDate));
  }


  function legacyTrailerMoneyTotal(cells = []) {
    const preferredIndexes = [5, 6, 4, 7, 8];
    const seen = new Set();
    const values = [];

    const collectMoney = (raw, indexLabel) => {
      const key = `${indexLabel}|${String(raw ?? '').trim()}`;
      if (!String(raw ?? '').trim() || seen.has(key)) return;
      seen.add(key);
      const money = parseMoney(raw);
      if (Number.isFinite(money) && money > 0) values.push(money);
    };

    preferredIndexes.forEach((index) => {
      if (index >= cells.length) return;
      collectMoney(cells[index], index);
    });

    cells.forEach((value, index) => collectMoney(value, `all-${index}`));
    if (!values.length) return 0;
    return Math.max(...values);
  }

  function looksLikeLegacyTrailerRow(cells = []) {
    const normalized = cells.map((value) => utils.normalizeText(value));
    if (!normalized.some(Boolean)) return false;
    const joined = normalized.join(' ').toLowerCase();
    const hasTotalWord = /\b(total|totals|grand total|report total|broadcast total)\b/.test(joined);
    const missingProgramIdentity = !utils.normalizeText(cells[3]) && !utils.normalizeText(cells[4]);
    const fewValues = normalized.filter(Boolean).length <= 4;
    const hasTrailerShape = hasTotalWord || (missingProgramIdentity && fewValues);
    return Boolean(hasTrailerShape && legacyTrailerMoneyTotal(cells) > 0 && !looksLikeLegacyBreakDataRow(cells));
  }

  function looksLikeLegacySummaryHeaderRow(cells = []) {
    const keys = cells.map((value) => keyify(value));
    const joined = keys.join(' ');
    const hasIdentity = (joined.includes('call_letters') || joined.includes('station'))
      && (joined.includes('date') || joined.includes('air_date'))
      && (joined.includes('program_time') || joined.includes('air_time') || joined.includes('break_time'))
      && (joined.includes('program_name') || joined.includes('program_title'));
    const hasSummaryMetrics = /(^|_)breaks?($|_)|number_of_breaks|of_breaks/.test(joined)
      && (joined.includes('break_minutes') || joined.includes('duration') || joined.includes('minutes'))
      && joined.includes('pledges')
      && joined.includes('dollars');
    return Boolean(hasIdentity && hasSummaryMetrics);
  }

  function looksLikeLegacySummaryBreakDataRow(cells = []) {
    if (!looksLikeLegacyBreakDataRow(cells) || cells.length < 10) return false;
    const breakCount = parseInteger(cells[5]);
    const durationMinutes = parseDurationMinutes(cells[6]);
    const pledges = parseInteger(cells[7]);
    const dollars = parseMoney(cells[8]);
    const finalCount = parseInteger(cells[9]);
    const finalHasValue = !utils.isBlank(cells[9]);
    const breakCountLooksRight = Number.isFinite(breakCount) && breakCount >= 0 && breakCount <= 40;
    const durationLooksRight = Number.isFinite(durationMinutes) && durationMinutes >= 0 && durationMinutes <= 600;
    const pledgesLooksRight = Number.isFinite(pledges) && pledges >= 0;
    const dollarsLooksRight = Number.isFinite(dollars) && dollars >= 0;
    const finalCountLooksRight = !finalHasValue || (Number.isFinite(finalCount) && finalCount >= 0);
    return Boolean(breakCountLooksRight && durationLooksRight && pledgesLooksRight && dollarsLooksRight && finalCountLooksRight);
  }

  function legacyHeadersForRows(rows = []) {
    const legacyDataRows = rows.filter((cells) => looksLikeLegacyBreakDataRow(cells));
    const summaryRows = legacyDataRows.filter((cells) => looksLikeLegacySummaryBreakDataRow(cells));
    const summaryHeaderSeen = rows.some((cells) => looksLikeLegacySummaryHeaderRow(cells));
    const headerLikeRows = rows.filter((cells) => looksLikeHeaderRow(cells));
    const headerMentionsSecondary = headerLikeRows.some((cells) => cells.map((value) => keyify(value)).join(' ').includes('secondary_dollars'));
    const likelySummaryLayout = Boolean(summaryHeaderSeen || (summaryRows.length && summaryRows.length >= Math.ceil(Math.max(1, legacyDataRows.length) * 0.5)));

    if (likelySummaryLayout) {
      return {
        headers: ['Station', 'Air Date', 'Air Time', 'NOLA', 'Program Title', 'Break Count', 'Program Minutes', 'Pledges', 'Dollars', 'Sustainers'],
        layout: 'legacy_pledge_break_summary_shifted'
      };
    }

    if (headerMentionsSecondary) {
      return {
        headers: ['Station', 'Air Date', 'Air Time', 'NOLA', 'Program Title', 'Dollars', 'Secondary Dollars', 'Pledges', 'Program Minutes', 'Sustainers'],
        layout: 'legacy_pbs_break_report_secondary_dollars'
      };
    }

    return {
      headers: ['Station', 'Air Date', 'Air Time', 'NOLA', 'Program Title', 'Dollars', 'Pledges', 'Program Minutes', 'Sustainers'],
      layout: 'legacy_pbs_break_report'
    };
  }

  function parseLegacyBreakReport(rows = []) {
    const headerInfo = legacyHeadersForRows(rows);
    const headers = headerInfo.headers;
    const records = [];
    const diagnostics = {
      detectedFormat: headerInfo.layout,
      embeddedHeaderRows: 0,
      totalRowsSkipped: 0,
      trailerRowsSkipped: 0,
      trailerTotalsDollars: 0,
      rowsWithExtraColumns: 0,
      rowsWithMissingColumns: 0
    };
    rows.forEach((cells) => {
      const normalized = cells.map((value) => utils.normalizeText(value));
      if (!normalized.some(Boolean)) return;
      if (looksLikeHeaderRow(cells) || looksLikeLegacySummaryHeaderRow(cells)) {
        diagnostics.embeddedHeaderRows += 1;
        return;
      }
      if (looksLikeLegacyTrailerRow(cells)) {
        const trailerMoney = legacyTrailerMoneyTotal(cells);
        if (Number.isFinite(trailerMoney) && trailerMoney > 0) diagnostics.trailerTotalsDollars = Math.max(Number(diagnostics.trailerTotalsDollars || 0), trailerMoney);
        diagnostics.trailerRowsSkipped += 1;
        return;
      }
      if (!looksLikeLegacyBreakDataRow(cells)) {
        diagnostics.totalRowsSkipped += 1;
        return;
      }
      if (cells.length > headers.length) diagnostics.rowsWithExtraColumns += 1;
      if (cells.length < headers.length) diagnostics.rowsWithMissingColumns += 1;
      const out = {};
      headers.forEach((header, index) => {
        out[header] = cells[index] ?? '';
      });
      records.push(out);
    });
    return { headers, records, diagnostics };
  }

  function parseDelimited(text, delimiter) {
    const rows = parseCsvRows(text, delimiter);
    if (!rows.length) return { headers: [], records: [], diagnostics: { detectedFormat: 'empty' } };

    const firstRow = rows[0].map((value, index) => utils.normalizeText(value) || `column_${index + 1}`);
    const exactHeaderSet = new Set(firstRow.map((value) => keyify(value)));
    const looksStandardBreakHeader = exactHeaderSet.has('station')
      && exactHeaderSet.has('air_date')
      && exactHeaderSet.has('air_time')
      && exactHeaderSet.has('nola')
      && (exactHeaderSet.has('program_title') || exactHeaderSet.has('program_name'))
      && exactHeaderSet.has('dollars');
    if (looksStandardBreakHeader) {
      const headers = firstRow;
      const records = rows.slice(1).map((cells) => {
        const out = {};
        headers.forEach((header, index) => {
          out[header] = cells[index] ?? '';
        });
        return out;
      }).filter((record) => Object.values(record).some((value) => utils.normalizeText(value)));
      return { headers, records, diagnostics: { detectedFormat: 'headered_csv' } };
    }

    const secondRow = rows[1] || [];
    const fileLooksLegacy = !looksLikeHeaderRow(rows[0]) && looksLikeLegacyBreakDataRow(rows[0]);
    const hasEmbeddedHeader = rows.some((cells, index) => index > 0 && looksLikeHeaderRow(cells));
    const hasSummaryHeader = rows.some((cells) => looksLikeLegacySummaryHeaderRow(cells));
    const hasLegacyDataRows = rows.some((cells) => looksLikeLegacyBreakDataRow(cells));
    const hasShiftedSummaryRows = rows.some((cells) => looksLikeLegacySummaryBreakDataRow(cells));
    const shouldUseLegacy = fileLooksLegacy
      || (hasEmbeddedHeader && looksLikeLegacyBreakDataRow(secondRow))
      || (hasSummaryHeader && hasLegacyDataRows)
      || hasShiftedSummaryRows;
    if (shouldUseLegacy) return parseLegacyBreakReport(rows);

    const headers = firstRow;
    const records = rows.slice(1).map((cells) => {
      const out = {};
      headers.forEach((header, index) => {
        out[header] = cells[index] ?? '';
      });
      return out;
    }).filter((record) => Object.values(record).some((value) => utils.normalizeText(value)));
    return { headers, records, diagnostics: { detectedFormat: 'headered_csv' } };
  }


  function keyify(value) {
    return utils.normalizeLookupKey(value).replace(/\s+/g, '_');
  }

  function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function hashText(text) {
    let hash = 0;
    const src = String(text || '');
    for (let i = 0; i < src.length; i += 1) {
      hash = ((hash << 5) - hash) + src.charCodeAt(i);
      hash |= 0;
    }
    return `h${Math.abs(hash)}`;
  }

  function mapRowKeys(row = {}) {
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [keyify(key), value]));
  }

  function hasImportValue(value) {
    if (value instanceof Date) return !Number.isNaN(value.getTime());
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'boolean') return true;
    return !utils.isBlank(value);
  }

  function firstMatching(row, exactKeys = [], regex = null) {
    for (const key of exactKeys) {
      if (Object.prototype.hasOwnProperty.call(row, key) && hasImportValue(row[key])) return row[key];
    }
    if (!regex) return null;
    for (const [key, value] of Object.entries(row || {})) {
      if (regex.test(key) && hasImportValue(value)) return value;
    }
    return null;
  }

  function parseMoney(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const raw = String(value);
    const cleaned = raw.replace(/[$,]/g, '').trim();
    if (!cleaned) return null;
    const negative = /^\(.*\)$/.test(raw.trim());
    const num = Number(cleaned.replace(/[()]/g, ''));
    if (!Number.isFinite(num)) return null;
    return negative ? -num : num;
  }

  function parseInteger(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
    const num = Number(String(value).replace(/[^\d.-]/g, ''));
    return Number.isFinite(num) ? Math.trunc(num) : null;
  }

  function parseDurationMinutes(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
    const text = utils.normalizeText(value);
    if (!text) return null;
    const parts = text.split(':').map((part) => Number(part));
    if (parts.length === 3 && parts.every((part) => Number.isFinite(part))) {
      return Math.round((parts[0] * 60) + parts[1] + (parts[2] / 60));
    }
    if (parts.length === 2 && parts.every((part) => Number.isFinite(part))) {
      return Math.round(parts[0] + (parts[1] / 60));
    }
    return parseInteger(value);
  }

  function extractImportedFields(record = {}) {
    const mapped = mapRowKeys(record);
    const importedTitle = utils.normalizeText(firstMatching(mapped, ['program_title', 'program_name', 'title', 'program', 'show_title'], /(program(_name|_title)?|show(_title)?|title)/i));
    const nola = utils.normalizeText(firstMatching(mapped, ['nola_code', 'nola', 'program_nola'], /(^nola$|nola_code|program_nola|program_code|episode_code)/i));
    const airDateRaw = firstMatching(mapped, ['air_date', 'date', 'broadcast_date'], /(^air_date$|broadcast_date|date$)/i);
    const airTimeRaw = firstMatching(mapped, ['air_time', 'time', 'broadcast_time'], /(^air_time$|broadcast_time|time$)/i);
    const station = utils.normalizeText(firstMatching(mapped, ['station'], /(^station$)/i));

    let primaryDollars = parseMoney(firstMatching(mapped, ['dollars', 'contribution_total', 'total_contributions', 'revenue'], /(^dollars$|contribution|revenue|gross|amount)/i));
    let secondaryDollars = parseMoney(firstMatching(mapped, ['secondary_dollars', 'secondary_amount'], /(^secondary_dollars$|^secondary_amount$|secondary.*dollars|secondary.*amount)/i));
    let pledges = parseInteger(firstMatching(mapped, ['pledges', 'pledge_count'], /(^pledges$|^pledge_count$)/i));
    let programMinutes = parseDurationMinutes(firstMatching(mapped, ['program_minutes', 'minutes'], /(^program_minutes$|^minutes$)/i));
    let sustainers = parseInteger(firstMatching(mapped, ['sustainers'], /(^sustainers$)/i));

    const looksShiftedLegacyWithoutSecondary = Object.prototype.hasOwnProperty.call(mapped, 'secondary_dollars')
      && Object.prototype.hasOwnProperty.call(mapped, 'pledges')
      && Object.prototype.hasOwnProperty.call(mapped, 'program_minutes')
      && !Object.prototype.hasOwnProperty.call(mapped, 'program_name')
      && (!Object.prototype.hasOwnProperty.call(mapped, 'sustainers') || utils.isBlank(mapped.sustainers))
      && parseInteger(mapped.secondary_dollars) != null
      && parseInteger(mapped.pledges) != null
      && parseInteger(mapped.program_minutes) != null;

    if (looksShiftedLegacyWithoutSecondary) {
      secondaryDollars = null;
      pledges = parseInteger(mapped.secondary_dollars);
      programMinutes = parseInteger(mapped.pledges);
      sustainers = parseInteger(mapped.program_minutes);
    }

    const dollars = Number.isFinite(primaryDollars) || Number.isFinite(secondaryDollars)
      ? (Number(primaryDollars || 0) + Number(secondaryDollars || 0))
      : null;

    return {
      mapped,
      importedTitle,
      nola,
      airDateRaw,
      airTimeRaw,
      station,
      primaryDollars,
      secondaryDollars,
      dollars,
      pledges,
      programMinutes,
      sustainers
    };
  }

  function summarizeRawParsedRecords(records = []) {
    const summary = {
      rawFileTotalDollars: 0,
      rawProgramSpecificTotalDollars: 0,
      rawNonSpecificTotalDollars: 0,
      parsedAiringRows: 0,
      parsedNonSpecificRows: 0
    };
    (Array.isArray(records) ? records : []).forEach((record) => {
      const extracted = extractImportedFields(record);
      if (!Number.isFinite(extracted.dollars)) return;
      summary.parsedAiringRows += 1;
      summary.rawFileTotalDollars += extracted.dollars;
      if (isNonSpecificNola(extracted.nola) || isNonSpecificTitle(extracted.importedTitle)) {
        summary.parsedNonSpecificRows += 1;
        summary.rawNonSpecificTotalDollars += extracted.dollars;
      } else {
        summary.rawProgramSpecificTotalDollars += extracted.dollars;
      }
    });
    return summary;
  }

  function buildRawAccountingRows(records = [], normalizedEntries = [], meta = {}) {
    const normalizedBySourceIndex = new Map((Array.isArray(normalizedEntries) ? normalizedEntries : [])
      .filter((entry) => entry && Number.isInteger(entry.sourceIndex))
      .map((entry) => [entry.sourceIndex, entry]));
    return (Array.isArray(records) ? records : []).map((record, index) => {
      const extracted = extractImportedFields(record);
      const importedTitle = extracted.importedTitle;
      const nola = extracted.nola;
      const airDate = parseDateish(extracted.airDateRaw);
      const airTime = parseTimeish(extracted.airTimeRaw);
      const dollars = extracted.dollars;
      const pledges = extracted.pledges;
      const normalizedEntry = normalizedBySourceIndex.get(index) || null;
      const normalizedRow = normalizedEntry?.row || null;
      const rawBucket = !Number.isFinite(dollars)
        ? 'no_dollars'
        : ((isNonSpecificNola(nola) || isNonSpecificTitle(importedTitle)) ? 'non_specific' : 'program_specific');
      const normalizedState = normalizedRow ? 'yes' : 'no';
      const matchState = normalizedRow
        ? (isNonSpecificRow(normalizedRow) ? 'non-specific' : (isImportMatched(normalizedRow) ? 'matched' : 'unmatched'))
        : 'skipped';
      const notes = [];
      if (!Number.isFinite(dollars)) notes.push('No parseable dollars value');
      if (normalizedRow && Number.isFinite(dollars) && Math.abs((Number(normalizedRow.dollars || 0) || 0) - dollars) >= 0.01) notes.push(`Normalized dollars ${utils.formatMoney(Number(normalizedRow.dollars || 0) || 0)}`);
      if (normalizedEntry?.warning) notes.push(normalizedEntry.warning);
      if (normalizedRow && normalizedRow.match_reason && !isImportMatched(normalizedRow) && !isNonSpecificRow(normalizedRow)) notes.push(normalizedRow.match_reason);
      return {
        fileKey: meta.fileKey || '',
        fileName: meta.fileName || '',
        sourceRowNumber: index + 2,
        airDate: airDate || '',
        airTime: airTime || '',
        importedTitle: importedTitle || '',
        nola: nola || '',
        dollars: Number.isFinite(dollars) ? dollars : null,
        pledges: Number.isFinite(pledges) ? pledges : null,
        rawBucket,
        rawCounted: Number.isFinite(dollars),
        normalized: normalizedState,
        matchState,
        note: notes.join(' | '),
        normalizedRowHash: normalizedRow?.row_hash || '',
        normalizedDollars: normalizedRow && Number.isFinite(Number(normalizedRow.dollars)) ? Number(normalizedRow.dollars) : null
      };
    }).filter((entry) => entry.rawCounted || entry.normalized === 'yes' || entry.note);
  }

  function buildAccountingSummaryRows() {
    const perFile = new Map();
    (imp().fileSummaries || []).forEach((summary) => {
      perFile.set(summary.fileKey, {
        fileKey: summary.fileKey,
        fileName: summary.fileName,
        rawTotalDollars: Number(summary.rawFileTotalDollars || 0) || 0,
        rawNonSpecificDollars: Number(summary.rawNonSpecificTotalDollars || 0) || 0,
        normalizedTotalDollars: 0,
        matchedTotalDollars: 0,
        unmatchedTotalDollars: 0
      });
    });
    (imp().airingsRows || []).forEach((row) => {
      const fileKey = row.source_file_key || '';
      if (!perFile.has(fileKey)) {
        perFile.set(fileKey, {
          fileKey,
          fileName: row.source_file_name || fileKey || 'Imported file',
          rawTotalDollars: 0,
          rawNonSpecificDollars: 0,
          normalizedTotalDollars: 0,
          matchedTotalDollars: 0,
          unmatchedTotalDollars: 0
        });
      }
      const bucket = perFile.get(fileKey);
      const dollars = Number(row.dollars || 0) || 0;
      bucket.normalizedTotalDollars += dollars;
      if (isImportMatched(row)) bucket.matchedTotalDollars += dollars;
      else bucket.unmatchedTotalDollars += dollars;
    });
    return [...perFile.values()].map((item) => ({
      ...item,
      rawVsNormalizedDifference: Math.round((Number(item.rawTotalDollars || 0) - Number(item.normalizedTotalDollars || 0)) * 100) / 100,
      rawVsMatchedDifference: Math.round((Number(item.rawTotalDollars || 0) - Number(item.matchedTotalDollars || 0)) * 100) / 100
    })).sort((a, b) => String(a.fileName || '').localeCompare(String(b.fileName || '')));
  }

  function parseDateish(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return utils.dateKeyFromDate(value);
    if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 80000) {
      const base = Date.UTC(1899, 11, 30);
      const date = new Date(base + Math.round(value) * 86400000);
      if (!Number.isNaN(date.getTime())) return utils.dateKeyFromDate(date);
    }
    const text = utils.normalizeText(value);
    if (!text) return '';
    if (/^\d{6}$/.test(text)) {
      const mm = text.slice(0, 2);
      const dd = text.slice(2, 4);
      const yy = text.slice(4, 6);
      return `20${yy}-${mm}-${dd}`;
    }
    if (/^\d{8}$/.test(text)) {
      if (text.startsWith('19') || text.startsWith('20')) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
      return `${text.slice(4, 8)}-${text.slice(0, 2)}-${text.slice(2, 4)}`;
    }
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) return '';
    return utils.dateKeyFromDate(date);
  }

  function excelFractionTime(value) {
    const num = typeof value === 'number' ? value : Number(String(value ?? '').trim());
    if (!Number.isFinite(num) || num < 0 || num >= 1) return '';
    let totalMinutes = Math.round(num * 24 * 60);
    if (totalMinutes >= 1440) totalMinutes = 1439;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;
  }

  function parseTimeish(value) {
    if (value == null || value === '') return '';
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return `${String(value.getHours()).padStart(2, '0')}:${String(value.getMinutes()).padStart(2, '0')}:00`;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const excel = excelFractionTime(value);
      if (excel) return excel;
      const raw = String(Math.trunc(value));
      if (raw.length <= 4) {
        const padded = raw.padStart(4, '0');
        return `${padded.slice(0, 2)}:${padded.slice(2, 4)}:00`;
      }
    }
    const text = utils.normalizeText(value);
    if (!text) return '';
    const excel = excelFractionTime(text);
    if (excel) return excel;
    if (/^\d{3,4}$/.test(text)) {
      const padded = text.padStart(4, '0');
      return `${padded.slice(0, 2)}:${padded.slice(2, 4)}:00`;
    }
    const twelveHour = text.match(/^(\d{1,2}):?(\d{2})\s*([ap]m)$/i);
    if (twelveHour) {
      let hours = Number(twelveHour[1]);
      const minutes = twelveHour[2];
      const suffix = twelveHour[3].toLowerCase();
      if (suffix === 'pm' && hours < 12) hours += 12;
      if (suffix === 'am' && hours === 12) hours = 0;
      return `${String(hours).padStart(2, '0')}:${minutes}:00`;
    }
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) {
      const parts = text.split(':');
      return `${parts[0].padStart(2, '0')}:${parts[1]}:${(parts[2] || '00').padStart(2, '0')}`;
    }
    return '';
  }

  function composeDateTime(dateText, timeText) {
    const dateKey = parseDateish(dateText);
    if (!dateKey) return '';
    const time = parseTimeish(timeText);
    const stamp = time ? `${dateKey}T${time}` : `${dateKey}T12:00:00`;
    const dt = new Date(stamp);
    return Number.isNaN(dt.getTime()) ? '' : dt.toISOString();
  }

  function parseDateRangeFromFilename(fileName = '') {
    const text = String(fileName || '');
    const matches = [...text.matchAll(/(\d{6,8})/g)].map((entry) => entry[1]);
    if (matches.length < 2) return { driveStartDate: '', driveEndDate: '', fundraiserLabel: '' };
    const start = parseDateish(matches[0]);
    const end = parseDateish(matches[1]);
    const labelBits = [];
    if (start) labelBits.push(utils.formatDate(start));
    if (end) labelBits.push(utils.formatDate(end));
    return {
      driveStartDate: start,
      driveEndDate: end,
      fundraiserLabel: labelBits.length === 2 ? `Imported pledge ${labelBits[0]} – ${labelBits[1]}` : ''
    };
  }

  function buildLibraryLookup() {
    const rows = importLibraryRows();
    const byNola = new Map();
    const byProgramId = new Map();
    const titleBuckets = new Map();
    const compactTitleBuckets = new Map();
    const titleCandidates = [];
    const seenCandidateIds = new Set();
    rows.forEach((row) => {
      const programIdKey = String(derive.programId(row) || '').trim();
      if (programIdKey && !byProgramId.has(programIdKey)) byProgramId.set(programIdKey, row);
      const nolaKey = importNolaCodeKey(derive.nola(row));
      if (nolaKey && !byNola.has(nolaKey)) byNola.set(nolaKey, row);
      const title = derive.title(row);
      const titleKey = utils.normalizeLookupKey(title);
      const compactTitleKey = compactImportTitleKey(title);
      if (!titleKey) return;
      if (!titleBuckets.has(titleKey)) titleBuckets.set(titleKey, []);
      titleBuckets.get(titleKey).push(row);
      if (compactTitleKey) {
        if (!compactTitleBuckets.has(compactTitleKey)) compactTitleBuckets.set(compactTitleKey, []);
        compactTitleBuckets.get(compactTitleKey).push(row);
      }
      const id = String(derive.programId(row) || '').trim() || `${titleKey}|${titleCandidates.length}`;
      if (seenCandidateIds.has(id)) return;
      seenCandidateIds.add(id);
      titleCandidates.push({
        row,
        id,
        title,
        titleKey,
        compactTitleKey,
        tokens: titleTokens(title)
      });
    });
    const byUniqueTitle = new Map();
    titleBuckets.forEach((items, key) => {
      if (items.length === 1) byUniqueTitle.set(key, items[0]);
    });
    const byUniqueCompactTitle = new Map();
    compactTitleBuckets.forEach((items, key) => {
      if (items.length === 1) byUniqueCompactTitle.set(key, items[0]);
    });
    return { byNola, byProgramId, byUniqueTitle, byUniqueCompactTitle, titleCandidates };
  }


  function compactImportTitleKey(title = '', nola = '') {
    let key = utils.normalizeLookupKey(title)
      .replace(/\b(wnmu|pbs|tv|hd)\b/g, ' ')
      .replace(/\b(the|a|an)\b/g, ' ')
      .replace(/\bseason\s+\d+\b/g, ' ')
      .replace(/\bepisode\s+\d+\b/g, ' ');
    const nolaKey = importNolaCodeKey(nola);
    if (nolaKey) key = key.replace(new RegExp(`\\b${escapeRegExp(nolaKey)}\\b$`, 'i'), ' ');
    key = key.replace(/\b\d{3,6}\b$/g, ' ');
    return key.replace(/\s+/g, ' ').trim();
  }

  function titleTokens(title = '') {
    return compactImportTitleKey(title)
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 3);
  }

  function levenshteinDistance(a = '', b = '') {
    const left = String(a || '');
    const right = String(b || '');
    if (left === right) return 0;
    if (!left.length) return right.length;
    if (!right.length) return left.length;
    const prev = Array.from({ length: right.length + 1 }, (_v, i) => i);
    const curr = Array(right.length + 1).fill(0);
    for (let i = 1; i <= left.length; i += 1) {
      curr[0] = i;
      for (let j = 1; j <= right.length; j += 1) {
        const cost = left[i - 1] === right[j - 1] ? 0 : 1;
        curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      }
      for (let j = 0; j <= right.length; j += 1) prev[j] = curr[j];
    }
    return prev[right.length];
  }

  function tokenOverlapScore(importedTokens = [], libraryTokens = []) {
    const a = new Set(importedTokens || []);
    const b = new Set(libraryTokens || []);
    if (!a.size || !b.size) return 0;
    let hits = 0;
    a.forEach((token) => { if (b.has(token)) hits += 1; });
    return (2 * hits) / (a.size + b.size);
  }

  function titleSimilarityScore(importedTitle = '', candidate = {}) {
    const importedKey = compactImportTitleKey(importedTitle);
    const libraryKey = candidate.compactTitleKey || compactImportTitleKey(candidate.title);
    if (!importedKey || !libraryKey) return 0;
    if (importedKey === libraryKey) return 1;

    const shorter = importedKey.length <= libraryKey.length ? importedKey : libraryKey;
    const longer = importedKey.length > libraryKey.length ? importedKey : libraryKey;
    if (shorter.length >= 12 && longer.startsWith(shorter)) return 0.97;
    if (shorter.length >= 14 && longer.includes(shorter)) return 0.94;

    const maxLen = Math.max(importedKey.length, libraryKey.length);
    const levScore = maxLen ? 1 - (levenshteinDistance(importedKey, libraryKey) / maxLen) : 0;
    const tokenScore = tokenOverlapScore(titleTokens(importedTitle), candidate.tokens || titleTokens(candidate.title));
    return Math.max(0, Math.min(1, (levScore * 0.56) + (tokenScore * 0.44)));
  }

  function findFuzzyTitleMatch(importedTitle = '', libraryLookup = {}) {
    const title = utils.normalizeText(importedTitle);
    if (!title || !Array.isArray(libraryLookup.titleCandidates)) return null;
    const scored = libraryLookup.titleCandidates
      .map((candidate) => ({ ...candidate, score: titleSimilarityScore(title, candidate) }))
      .filter((candidate) => candidate.score >= 0.82)
      .sort((a, b) => b.score - a.score || utils.compareText(a.title, b.title));
    if (!scored.length) return null;
    const best = scored[0];
    const second = scored[1] || null;
    const margin = second ? best.score - second.score : 1;
    const bestPercent = Math.round(best.score * 100);
    const secondPercent = second ? Math.round(second.score * 100) : null;
    const ambiguous = second && second.score >= 0.9 && margin < 0.04;
    if (best.score >= 0.94 && !ambiguous && margin >= 0.025) {
      return {
        row: best.row,
        mode: 'auto',
        score: best.score,
        reason: `Auto-matched by strong title similarity (${bestPercent}%). Imported “${title}” → library “${derive.title(best.row)}”.`
      };
    }
    if (best.score >= 0.86) {
      return {
        row: best.row,
        mode: 'suggest',
        score: best.score,
        reason: `Suggested title match (${bestPercent}%${secondPercent ? `; next closest ${secondPercent}%` : ''}). Review before applying: “${title}” → “${derive.title(best.row)}”.`
      };
    }
    return null;
  }

  function guessTarget(headers = [], rows = [], fileName = '') {
    const sampleKeys = headers.map(keyify);
    const joined = sampleKeys.join(' ');
    if (/pbs_break_report|break report/i.test(fileName)) return 'airings';
    const hasAiringShape = /(air_date|air_time|program_title|nola|dollars|pledges|program_minutes|sustainers)/.test(joined);
    return hasAiringShape ? 'airings' : 'airings';
  }

  function computeImportRowHash(row = {}) {
    const baseForHash = {
      station: utils.normalizeText(row.station) || '',
      imported_program_title: utils.normalizeText(row.imported_program_title || row.program_title || row.title) || '',
      nola_code: utils.normalizeText(row.nola_code) || '',
      imported_nola_code: utils.normalizeText(row.imported_nola_code) || '',
      source_report_code: utils.normalizeText(row.source_report_code || row.imported_report_code) || '',
      air_date: utils.normalizeText(row.air_date) || '',
      air_time: utils.normalizeText(row.air_time) || '',
      dollars: Number(row.dollars || 0) || 0,
      pledges: Number(row.pledge_count || 0) || 0,
      drive_start_date: utils.normalizeText(row.drive_start_date) || '',
      drive_end_date: utils.normalizeText(row.drive_end_date) || '',
      source_file_name: utils.normalizeText(row.source_file_name) || ''
    };
    return hashText(stableStringify(baseForHash));
  }

  function importNolaTitleConflict(importedTitle,libraryTitle,nolaKey) {
    const a=importTitleKey(importedTitle),b=importTitleKey(libraryTitle);
    if (!a||!b||a===b) return '';
    const series=new Set(['nature','nova','frontline','great performances','masterpiece','american experience']);
    if (series.has(a) && !/\d/.test(nolaKey) && b.startsWith(a+' ')) {
      return 'Generic series code does not identify the episode; review the scheduled title.';
    }
    const importedTokens=titleTokens(importedTitle),libraryTokens=new Set(titleTokens(libraryTitle));
    if (importedTokens.length && libraryTokens.size && !importedTokens.some(t=>libraryTokens.has(t)) && titleSimilarityScore(importedTitle,{title:libraryTitle})<0.55) {
      return 'Conflicting report title and NOLA; review the correct program before linking.';
    }
    return '';
  }

  function findProgramForImport({ importedTitle = '', nola = '', station = '' }, libraryLookup) {
    const importedCode = utils.normalizeText(nola || '');
    const importedLibraryNola = libraryNolaForImport(importedCode);
    const reportOnlyCode = Boolean(importedCode && !importedLibraryNola && isReportOnlyProgramCode(importedCode));
    const nolaKey = importNolaCodeKey(importedLibraryNola);
    if (nolaKey && libraryLookup.byNola.has(nolaKey)) {
      const candidate=libraryLookup.byNola.get(nolaKey);
      const conflict=importNolaTitleConflict(importedTitle,derive.title(candidate),nolaKey);
      if (conflict) {
        // A specific, explicitly remembered correction may override a contradictory code.
        // Never use a broad series-title rule to identify an individual episode.
        const rule=findAliasRuleForRow({station,imported_program_title:importedTitle,nola_code:importedCode});
        const remembered=rule && !new Set(['nature','nova','frontline','great performances','masterpiece','american experience']).has(importTitleKey(importedTitle))
          && importTitleKey(rule.importedTitle)===importTitleKey(importedTitle)
          && importNolaCodeKey(rule.importedNola||'')===importNolaCodeKey(importedCode)
          ? importLibraryRows().find(row=>String(derive.programId(row)||'')===String(rule.targetProgramId||'')):null;
        if (remembered) return {program:remembered,matchMethod:'saved_title_rule',matchReason:'Matched from an explicit saved title/NOLA correction.'};
        return {program:null,matchMethod:'unmatched',matchReason:conflict,rejectedNola:true};
      }
      return { program:candidate,matchMethod:'nola',matchReason:`Matched by NOLA ${importedLibraryNola}.` };
    }
    const titleKey = importTitleKey(importedTitle);
    if (titleKey && libraryLookup.byUniqueTitle.has(titleKey)) {
      return { program: libraryLookup.byUniqueTitle.get(titleKey), matchMethod: 'title_exact', matchReason: 'Matched by exact imported title.' };
    }
    const compactTitleKey = compactImportTitleKey(importedTitle, importedCode);
    if (compactTitleKey && libraryLookup.byUniqueCompactTitle?.has(compactTitleKey)) {
      return { program: libraryLookup.byUniqueCompactTitle.get(compactTitleKey), matchMethod: 'title_clean_exact', matchReason: 'Matched by cleaned imported title after stripping report-only code/noise.' };
    }
    const aliasRule = findAliasRuleForRow({ station, imported_program_title: importedTitle, nola_code: importedCode });
    if (aliasRule) {
      const target = importLibraryRows().find((row) => String(derive.programId(row) || '').trim() === String(aliasRule.targetProgramId || '').trim()) || null;
      if (target) {
        const scopeLabel = aliasRule.matchScope === 'title' ? 'saved import-title rule' : 'saved import-title/NOLA rule';
        return { program: target, matchMethod: 'saved_title_rule', matchReason: `Matched from a ${scopeLabel}.` };
      }
    }
    const specificNola = /\d{3,}/.test(nolaKey);
    if ((reportOnlyCode || specificNola) && broadImportedTitle(importedTitle)) {
      const sourceLabel = reportOnlyCode ? `Report ID ${importedCode}` : `NOLA ${importedLibraryNola}`;
      return { program: null, matchMethod: 'unmatched', matchReason: `${sourceLabel} did not provide a safe pledge-library identity. The imported title “${importedTitle}” is too broad for automatic fuzzy matching.` };
    }
    const fuzzy = findFuzzyTitleMatch(importedTitle, libraryLookup);
    if (fuzzy?.mode === 'auto' && fuzzy.row) {
      return { program: fuzzy.row, matchMethod: 'title_fuzzy', matchReason: fuzzy.reason, fuzzyScore: fuzzy.score };
    }
    if (fuzzy?.mode === 'suggest' && fuzzy.row) {
      return { program: null, suggestedProgram: fuzzy.row, matchMethod: 'suggested_title', matchReason: fuzzy.reason, fuzzyScore: fuzzy.score };
    }
    if (reportOnlyCode) {
      return { program: null, matchMethod: 'unmatched', matchReason: `Report ID ${importedCode} is source metadata only and is not treated as a pledge-library program ID. No safe library match was found from the imported title.` };
    }
    return { program: null, matchMethod: 'unmatched', matchReason: importedLibraryNola ? `No pledge-library match found for NOLA ${importedLibraryNola}.` : 'No pledge-library match found for that imported title.' };
  }

  function normalizeAiringRow(row, meta, libraryLookup) {
    const extracted = extractImportedFields(row);
    const importedTitle = extracted.importedTitle;
    const nola = extracted.nola;
    const importedReportCode = isReportOnlyProgramCode(nola) ? utils.normalizeText(nola) : '';
    const importedLibraryNola = libraryNolaForImport(nola);
    if (!nola && !importedTitle) {
      return { row: null, warning: `Skipped one row in ${meta.fileName} because it had neither a usable title nor a NOLA.` };
    }

    const airDateRaw = extracted.airDateRaw;
    const airTimeRaw = extracted.airTimeRaw;
    const airDate = parseDateish(airDateRaw);
    const airTime = parseTimeish(airTimeRaw);
    const airedAt = composeDateTime(airDateRaw, airTimeRaw);

    const station = extracted.station;
    const primaryDollars = extracted.primaryDollars;
    const secondaryDollars = extracted.secondaryDollars;
    const dollars = extracted.dollars;
    const pledges = extracted.pledges;
    const programMinutes = extracted.programMinutes;
    const sustainers = extracted.sustainers;
    const isNonSpecific = isNonSpecificNola(nola) || isNonSpecificTitle(importedTitle);
    const reportTotalDollars = Number.isFinite(Number(meta.reportTotalDollars)) ? Number(meta.reportTotalDollars) : null;

    let matchedProgram = null;
    let suggestedProgram = null;
    let matchMethod = 'unmatched';
    let matchReason = '';
    let rejectedNola=false;
    if (isNonSpecific) {
      matchMethod = 'non_specific';
      matchReason = 'Non-specific broadcast row';
    } else {
      const match = findProgramForImport({ importedTitle, nola, station }, libraryLookup);
      matchedProgram = match.program || null;
      matchMethod = match.matchMethod;
      matchReason = match.matchReason;
      suggestedProgram = match.suggestedProgram || null;
      rejectedNola=Boolean(match.rejectedNola);
    }
    const matchedLibraryTitle = matchedProgram ? derive.title(matchedProgram) : '';
    const matchedProgramId = matchedProgram ? derive.programId(matchedProgram) : '';
    const matchedProgramNola = matchedProgram ? (derive.nola(matchedProgram) || '') : '';
    const titleMismatch = matchedProgram && importedTitle && utils.normalizeLookupKey(importedTitle) !== utils.normalizeLookupKey(matchedLibraryTitle);

    const normalizedRow = {
      program_id: matchedProgramId || null,
      pledge_program_id: matchedProgramId || null,
      title: matchedLibraryTitle || importedTitle || null,
      program_title: matchedLibraryTitle || importedTitle || null,
      imported_program_title: importedTitle || null,
      matched_library_title: matchedLibraryTitle || null,
      nola_code: rejectedNola ? null : (matchedProgramNola || importedLibraryNola || null),
      imported_nola_code: importedLibraryNola || null,
      source_report_code: importedReportCode || null,
      station: station || null,
      aired_at: airedAt || null,
      air_date: airDate || null,
      air_time: airTime || null,
      dollars: Number.isFinite(dollars) ? dollars : null,
      dollars_primary: Number.isFinite(primaryDollars) ? primaryDollars : null,
      dollars_secondary: Number.isFinite(secondaryDollars) ? secondaryDollars : null,
      pledge_count: Number.isFinite(pledges) ? pledges : null,
      program_minutes: Number.isFinite(programMinutes) ? programMinutes : null,
      sustainer_count: Number.isFinite(sustainers) ? sustainers : null,
      fundraiser_label: meta.fundraiserLabel || null,
      drive_start_date: meta.driveStartDate || null,
      drive_end_date: meta.driveEndDate || null,
      source_file_name: meta.fileName,
      source_file_key: meta.fileKey || '',
      source_report_total_dollars: reportTotalDollars,
      source_report_type: meta.target,
      source_delimiter: meta.delimiterLabel,
      import_batch_id: imp().importBatchId || '',
      imported_by_email: state.userEmail || null,
      is_non_specific: isNonSpecific,
      match_method: isNonSpecific ? 'non_specific' : (matchedProgram ? matchMethod : (suggestedProgram ? 'suggested_title' : 'unmatched_nola')),
      match_reason: isNonSpecific ? 'Non-specific broadcast row' : (matchedProgram ? matchReason : matchReason || `No pledge-library match found for ${nola || importedTitle || 'that row'}.`),
      title_mismatch_flag: titleMismatch || false,
      pending_persist_match_rule: false,
      manual_match_program_id: null,
      manual_match_label: '',
      pending_manual_match_program_id: suggestedProgram ? String(derive.programId(suggestedProgram) || '').trim() : '',
      pending_manual_match_label: suggestedProgram ? (derive.title(suggestedProgram) || '') : '',
      raw_payload: extracted.mapped
    };
    normalizedRow.row_hash = computeImportRowHash(normalizedRow);

    const warning = isNonSpecific
      ? ''
      : matchedProgram
        ? (titleMismatch ? `Imported title “${importedTitle}” matched library title “${matchedLibraryTitle}”. Imported using the library title.` : '')
        : `${importedReportCode ? `Report ID ${importedReportCode}` : (importedLibraryNola || importedTitle)} from ${meta.fileName} did not match any title in the pledge library.`;

    return { row: normalizedRow, warning };
  }

  function dateKeyDistance(a = '', b = '') {
    if (!(a && b)) return Number.POSITIVE_INFINITY;
    const da = new Date(`${a}T12:00:00`);
    const db = new Date(`${b}T12:00:00`);
    if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return Number.POSITIVE_INFINITY;
    return Math.abs(Math.round((db.getTime() - da.getTime()) / 86400000));
  }

  function clusterDateKeys(dateKeys = []) {
    const sorted = [...new Set((dateKeys || []).filter(Boolean))].sort();
    if (!sorted.length) return [];
    const groups = [];
    let current = [sorted[0]];
    for (let index = 1; index < sorted.length; index += 1) {
      const next = sorted[index];
      const previous = current[current.length - 1];
      const gap = dateKeyDistance(previous, next);
      if (Number.isFinite(gap) && gap > IMPORTED_FUNDRAISER_CLUSTER_GAP_DAYS) {
        groups.push({ startDate: current[0], endDate: current[current.length - 1], dates: current.slice() });
        current = [next];
      } else {
        current.push(next);
      }
    }
    if (current.length) groups.push({ startDate: current[0], endDate: current[current.length - 1], dates: current.slice() });
    return groups;
  }

  function activityDateForRow(row = {}) {
    return utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '';
  }

  function rowHasFundraisingActivity(row = {}) {
    const dollars = Number(row.dollars || 0) || 0;
    const pledges = Number(row.pledge_count || 0) || 0;
    return dollars > 0 || pledges > 0;
  }

  function assignDriveRangesForFile(rows = [], summary = null) {
    const datedRows = rows.filter(Boolean);
    const dateKeys = datedRows.map((row) => activityDateForRow(row)).filter(Boolean);
    // Fundraiser boundaries are the report's full airing-date cluster, including $0 / 0-pledge rows.
    // Dollars identify performance, not whether a program belongs to the fundraiser.
    const clusters = clusterDateKeys(dateKeys);
    const fallbackStart = dateKeys.slice().sort()[0] || '';
    const fallbackEnd = dateKeys.slice().sort().slice(-1)[0] || fallbackStart;
    const resolvedClusters = clusters.length ? clusters : [{ startDate: fallbackStart, endDate: fallbackEnd, dates: [fallbackStart].filter(Boolean) }];
    datedRows.forEach((row) => {
      const rowDate = activityDateForRow(row);
      let cluster = resolvedClusters.find((entry) => rowDate && rowDate >= entry.startDate && rowDate <= entry.endDate) || null;
      if (!cluster) {
        cluster = resolvedClusters.slice().sort((a, b) => {
          const distA = Math.min(dateKeyDistance(rowDate, a.startDate), dateKeyDistance(rowDate, a.endDate));
          const distB = Math.min(dateKeyDistance(rowDate, b.startDate), dateKeyDistance(rowDate, b.endDate));
          return distA - distB;
        })[0] || null;
      }
      row.drive_start_date = cluster?.startDate || fallbackStart || row.drive_start_date || null;
      row.drive_end_date = cluster?.endDate || fallbackEnd || row.drive_end_date || null;
      row.fundraiser_label = (row.drive_start_date && row.drive_end_date)
        ? `Imported pledge ${utils.formatDate(row.drive_start_date)} – ${utils.formatDate(row.drive_end_date)}`
        : (summary?.fileName || row.source_file_name || 'Imported fundraiser');
      row.source_report_total_dollars = Number(summary?.rawFileTotalDollars || 0) || null;
      row.row_hash = computeImportRowHash(row);
    });
    if (summary) {
      summary.fundraiserClusterCount = resolvedClusters.length;
      summary.detectedStartDate = resolvedClusters[0]?.startDate || fallbackStart || '';
      summary.detectedEndDate = resolvedClusters[resolvedClusters.length - 1]?.endDate || fallbackEnd || '';
      summary.normalizedProgramSpecificTotalDollars = datedRows.filter((row) => !isNonSpecificRow(row)).reduce((sum, row) => sum + (Number(row.dollars || 0) || 0), 0);
      summary.normalizedNonSpecificTotalDollars = datedRows.filter((row) => isNonSpecificRow(row)).reduce((sum, row) => sum + (Number(row.dollars || 0) || 0), 0);
      summary.normalizedCombinedTotalDollars = Number(summary.normalizedProgramSpecificTotalDollars || 0) + Number(summary.normalizedNonSpecificTotalDollars || 0);
    }
    return resolvedClusters;
  }

  function updateFileSummaryReconciliation(summary = null) {
    if (!summary) return;
    const rawTotal = Number(summary.rawFileTotalDollars || 0) || 0;
    summary.reportTotalDollarsInput = rawTotal;
    summary.reportDifferenceDollars = 0;
  }

  function deriveRollups(airingsRows = []) {
    const groups = new Map();
    airingsRows.forEach((row) => {
      const driveKey = utils.normalizeLookupKey([
        row.fundraiser_label || '',
        row.drive_start_date || '',
        row.drive_end_date || '',
        row.source_file_name || ''
      ].join('|')) || `ungrouped|${row.source_file_name || 'file'}`;
      const key = `${driveKey}|${utils.normalizeLookupKey(row.nola_code || row.title || 'unknown')}`;
      if (!groups.has(key)) {
        groups.set(key, {
          title: row.title || row.program_title || row.imported_program_title || 'Untitled program',
          nola_code: row.nola_code || '',
          fundraiser_label: row.fundraiser_label || row.source_file_name || 'Imported batch',
          drive_start_date: row.drive_start_date || '',
          drive_end_date: row.drive_end_date || '',
          airing_count: 0,
          total_dollars: 0,
          total_pledges: 0,
          total_sustainers: 0,
          total_minutes: 0,
          program_id: row.program_id || row.pledge_program_id || null,
          pledge_program_id: row.pledge_program_id || row.program_id || null
        });
      }
      const bucket = groups.get(key);
      bucket.airing_count += 1;
      bucket.total_dollars += Number(row.dollars || 0);
      bucket.total_pledges += Number(row.pledge_count || 0);
      bucket.total_sustainers += Number(row.sustainer_count || 0);
      bucket.total_minutes += Number(row.program_minutes || 0);
    });
    return [...groups.values()].sort((a, b) => {
      const dateA = `${a.drive_start_date}|${a.nola_code}`;
      const dateB = `${b.drive_start_date}|${b.nola_code}`;
      return dateA.localeCompare(dateB);
    });
  }

  async function readFileText(file) {
    return file.text();
  }

  function normalizeWorkbookCell(value) {
    return value == null ? '' : value;
  }

  function workbookSheetPreference(name = '') {
    const key = utils.normalizeLookupKey(name);
    if (key === 'pbs break report') return 1;
    if (key === 'pledge break report summary') return 2;
    if (key === 'pledge detail break report') return 3;
    if (key === 'on air break tally sheet') return 4;
    return 99;
  }

  function findWorksheetHeaderRow(rows = []) {
    let best = { index: -1, score: 0 };
    rows.forEach((cells, index) => {
      const keys = (cells || []).map((value) => keyify(value));
      const joined = keys.join(' ');
      const score = [
        /station|call_letters/.test(joined),
        /air_date|date/.test(joined),
        /air_time|program_time|break_time/.test(joined),
        /nola|program/.test(joined),
        /program_title|program_name|title/.test(joined),
        /dollars/.test(joined),
        /pledges/.test(joined)
      ].filter(Boolean).length;
      if (score > best.score) best = { index, score };
    });
    return best.score >= 4 ? best.index : -1;
  }

  function pickValueByKeys(row = {}, keys = []) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(row, key) && hasImportValue(row[key])) return row[key];
    }
    return null;
  }

  function mapWorkbookRowToImportRecord(raw = {}) {
    const mapped = mapRowKeys(raw);
    const title = pickValueByKeys(mapped, ['program_title', 'program_name', 'title', 'show_title'])
      || firstMatching(mapped, ['program_title', 'program_name', 'title', 'show_title'], /(program_name|program_title|show_title|title)/i);
    const station = pickValueByKeys(mapped, ['station', 'call_letters']) || firstMatching(mapped, ['station', 'call_letters'], /(station|call_letters)/i);
    const airDate = pickValueByKeys(mapped, ['air_date', 'date', 'broadcast_date']) || firstMatching(mapped, ['air_date', 'date', 'broadcast_date'], /(^date$|air_date|broadcast_date)/i);
    const airTime = pickValueByKeys(mapped, ['air_time', 'program_time', 'break_time', 'broadcast_time']) || firstMatching(mapped, ['air_time', 'program_time', 'break_time', 'broadcast_time'], /(air_time|program_time|break_time|broadcast_time)/i);
    const nola = pickValueByKeys(mapped, ['nola', 'nola_code', 'program_nola']) || firstMatching(mapped, ['nola', 'nola_code', 'program_nola'], /(^nola$|nola_code|program_nola)/i);
    const dollars = pickValueByKeys(mapped, ['dollars', 'on_air_dollars']) || firstMatching(mapped, ['dollars', 'on_air_dollars'], /(^dollars$|on_air_dollars)/i);
    const pledges = pickValueByKeys(mapped, ['pledges', 'on_air_pledges']) || firstMatching(mapped, ['pledges', 'on_air_pledges'], /(^pledges$|on_air_pledges)/i);
    const programMinutes = pickValueByKeys(mapped, ['program_minutes', 'minutes'])
      || parseDurationMinutes(pickValueByKeys(mapped, ['break_minutes', 'length']));
    const sustainers = pickValueByKeys(mapped, ['sustainers']);
    const premiumCount = pickValueByKeys(mapped, ['num_of_premiums', 'number_of_premiums', 'of_premiums']);

    const titleText = utils.normalizeText(title);
    if (!titleText || /^totals?\b|^final total\b|^total\b/i.test(titleText)) return null;
    if (!utils.normalizeText(station) && /^totals?\b|^total\b/i.test(utils.normalizeText(pickValueByKeys(mapped, ['call_letters', 'station'])))) return null;

    return {
      Station: station || '',
      'Air Date': normalizeWorkbookCell(airDate),
      'Air Time': normalizeWorkbookCell(airTime),
      NOLA: nola || '',
      'Program Title': titleText,
      Dollars: dollars ?? '',
      Pledges: pledges ?? '',
      'Program Minutes': programMinutes ?? '',
      Sustainers: sustainers ?? '',
      'Premium Count': premiumCount ?? '',
      raw_workbook_row: raw
    };
  }

  function parseWorksheetRows(rows = [], sheetName = '') {
    const headerIndex = findWorksheetHeaderRow(rows);
    if (headerIndex < 0) return null;
    const headers = (rows[headerIndex] || []).map((value, index) => utils.normalizeText(value) || `column_${index + 1}`);
    const rawRecords = rows.slice(headerIndex + 1).map((cells) => {
      const out = {};
      headers.forEach((header, index) => { out[header] = cells[index] ?? ''; });
      return out;
    }).filter((record) => Object.values(record).some((value) => !utils.isBlank(value)));

    const records = rawRecords.map(mapWorkbookRowToImportRecord).filter(Boolean);
    if (!records.length) return null;
    const skipped = rawRecords.length - records.length;
    return {
      headers: ['Station', 'Air Date', 'Air Time', 'NOLA', 'Program Title', 'Dollars', 'Pledges', 'Program Minutes', 'Sustainers', 'Premium Count'],
      records,
      diagnostics: {
        detectedFormat: 'excel_workbook',
        workbookSheetName: sheetName,
        workbookRowsSkipped: skipped,
        trailerRowsSkipped: skipped,
        trailerTotalsDollars: 0,
        embeddedHeaderRows: 0,
        totalRowsSkipped: skipped
      }
    };
  }

  async function parseExcelWorkbook(file) {
    if (!window.XLSX?.read || !window.XLSX?.utils?.sheet_to_json) {
      throw new Error('Excel parser did not load yet. Refresh the page and try the .xls again.');
    }
    const buffer = await file.arrayBuffer();
    const workbook = window.XLSX.read(buffer, { type: 'array', cellDates: true, dense: false });
    const sheetNames = (workbook.SheetNames || []).slice().sort((a, b) => workbookSheetPreference(a) - workbookSheetPreference(b));
    const attempted = [];
    for (const sheetName of sheetNames) {
      const worksheet = workbook.Sheets[sheetName];
      if (!worksheet) continue;
      const rows = window.XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: true, defval: '' });
      const parsed = parseWorksheetRows(rows, sheetName);
      attempted.push(sheetName);
      if (parsed?.records?.length) return parsed;
    }
    throw new Error(`No usable pledge break rows were found in this workbook. Sheets checked: ${attempted.join(', ') || 'none'}.`);
  }

  async function parseImportFile(file) {
    const name = String(file?.name || '').toLowerCase();
    if (/\.(xlsx|xls)$/.test(name)) {
      const parsed = await parseExcelWorkbook(file);
      return {
        parsed,
        delimiterInfo: { label: parsed.diagnostics?.workbookSheetName ? `Excel: ${parsed.diagnostics.workbookSheetName}` : 'Excel workbook', delimiter: null }
      };
    }
    const text = await readFileText(file);
    const delimiterInfo = detectDelimiter(text);
    const parsed = parseDelimited(text, delimiterInfo.delimiter);
    return { parsed, delimiterInfo };
  }

  async function analyzeFiles(files = []) {
    imp().loading = true;
    imp().error = '';
    imp().rawFiles = files;
    imp().fileSummaries = [];
    imp().airingsRows = [];
    imp().driveRows = [];
    imp().warnings = [];
    imp().rawAccountingRows = [];
    imp().rawAccountingSummaries = [];
    imp().rawAccountingRows = [];
    imp().rawAccountingSummaries = [];
    imp().existingUnlinkedError = '';
    imp().lastAnalyzedAt = new Date().toISOString();
    imp().lastImportResult = null;
    imp().importBatchId = utils.makeId('import');
    setResultBanner('');
    renderAll();
    setStatus(`Analyzing ${utils.formatCount(files.length)} file${files.length === 1 ? '' : 's'}…`);

    try {
      // Never make a no-match decision using a partially loaded or filtered library.
      if (state.client) {
        await refreshImportCanonicalRows();
      }
      if (!importLibraryRows().length) throw Error('Program Library is not loaded. Refresh pledge titles before analyzing this report.');
      const libraryLookup = buildLibraryLookup();
      const savedTotals = storedReportTotals();
      const allAirings = [];
      for (const [fileIndex, file] of files.entries()) {
        const fileWarnings = [];
        try {
          const { parsed, delimiterInfo } = await parseImportFile(file);
          const fileKey = fileKeyForMeta(file, fileIndex);
          const detectedReportTotalDollars = Number.isFinite(Number(parsed?.diagnostics?.trailerTotalsDollars)) && Number(parsed.diagnostics.trailerTotalsDollars) > 0
            ? Number(parsed.diagnostics.trailerTotalsDollars)
            : null;
          const rawMoneySummary = summarizeRawParsedRecords(parsed.records);
          const storedTotal = Number(savedTotals[fileKey] || 0) || 0;
          const meta = {
            fileName: file.name,
            fileKey,
            target: imp().targetMode === 'auto' ? guessTarget(parsed.headers, parsed.records, file.name) : imp().targetMode,
            delimiterLabel: delimiterInfo.label,
            reportTotalDollars: storedTotal > 0 ? storedTotal : detectedReportTotalDollars,
            ...parseDateRangeFromFilename(file.name)
          };

          const normalized = [];
          const normalizedEntries = [];
          parsed.records.forEach((record, recordIndex) => {
            const result = normalizeAiringRow(record, meta, libraryLookup);
            normalizedEntries.push({ sourceIndex: recordIndex, row: result.row || null, warning: result.warning || '' });
            if (result.warning) fileWarnings.push(result.warning);
            if (result.row) normalized.push(result.row);
          });

          const fileSummary = {
            fileKey,
            fileName: file.name,
            delimiter: delimiterInfo.label,
            headerCount: parsed.headers.length,
            parsedRows: parsed.records.length,
            target: 'airings',
            normalizedRows: normalized.length,
            detectedFormat: parsed?.diagnostics?.detectedFormat || 'headered_csv',
            workbookSheetName: parsed?.diagnostics?.workbookSheetName || '',
            warnings: [],
            detectedReportTotalDollars,
            reportTotalDollarsInput: Number(rawMoneySummary.rawFileTotalDollars || 0) || 0,
            rawProgramSpecificTotalDollars: Number(rawMoneySummary.rawProgramSpecificTotalDollars || 0),
            rawNonSpecificTotalDollars: Number(rawMoneySummary.rawNonSpecificTotalDollars || 0),
            rawFileTotalDollars: Number(rawMoneySummary.rawFileTotalDollars || 0),
            normalizedProgramSpecificTotalDollars: 0,
            normalizedNonSpecificTotalDollars: 0,
            normalizedCombinedTotalDollars: 0,
            reportDifferenceDollars: null,
            fundraiserClusterCount: 0,
            detectedStartDate: '',
            detectedEndDate: '',
            accountingRows: []
          };

          assignDriveRangesForFile(normalized, fileSummary);
          updateFileSummaryReconciliation(fileSummary);
          fileSummary.accountingRows = buildRawAccountingRows(parsed.records, normalizedEntries, { fileKey, fileName: file.name });

          const parseDiagnostics = parsed.diagnostics || {};
          const summaryWarnings = [...new Set(fileWarnings)];
          if (parseDiagnostics.detectedFormat === 'excel_workbook') {
            summaryWarnings.unshift(`Excel workbook tab used: ${parseDiagnostics.workbookSheetName || 'detected sheet'}.`);
          }
          if (parseDiagnostics.detectedFormat === 'legacy_pbs_break_report') {
            summaryWarnings.unshift('Detected legacy PBS Break Report CSV format.');
          }
          if (parseDiagnostics.embeddedHeaderRows) {
            summaryWarnings.push(`${utils.formatCount(parseDiagnostics.embeddedHeaderRows)} embedded header row${parseDiagnostics.embeddedHeaderRows === 1 ? '' : 's'} skipped.`);
          }
          if (parseDiagnostics.trailerRowsSkipped) {
            summaryWarnings.push(`${utils.formatCount(parseDiagnostics.trailerRowsSkipped)} trailer / totals row${parseDiagnostics.trailerRowsSkipped === 1 ? '' : 's'} skipped.`);
            if (Number(parseDiagnostics.trailerTotalsDollars || 0) > 0) summaryWarnings.push(`Legacy report total detected: ${utils.formatMoney(Number(parseDiagnostics.trailerTotalsDollars || 0))}.`);
          }
          if (parseDiagnostics.totalRowsSkipped) {
            summaryWarnings.push(`${utils.formatCount(parseDiagnostics.totalRowsSkipped)} malformed legacy row${parseDiagnostics.totalRowsSkipped === 1 ? '' : 's'} skipped.`);
          }
          fileSummary.warnings = summaryWarnings.slice(0, 12);
          imp().fileSummaries.push(fileSummary);
          imp().rawAccountingRows.push(...(fileSummary.accountingRows || []));
          allAirings.push(...normalized);
        } catch (error) {
          const message = error?.message || String(error);
          imp().fileSummaries.push({
            fileKey: fileKeyForMeta(file, fileIndex),
            fileName: file.name,
            delimiter: '—',
            headerCount: 0,
            parsedRows: 0,
            target: 'airings',
            normalizedRows: 0,
            detectedFormat: 'unreadable',
            rawProgramSpecificTotalDollars: 0,
            rawNonSpecificTotalDollars: 0,
            rawFileTotalDollars: 0,
            normalizedProgramSpecificTotalDollars: 0,
            normalizedNonSpecificTotalDollars: 0,
            normalizedCombinedTotalDollars: 0,
            reportDifferenceDollars: null,
            fundraiserClusterCount: 0,
            detectedStartDate: '',
            detectedEndDate: '',
            warnings: [message]
          });
          imp().warnings.push(message);
        }
      }

      const deduped = new Map();
      allAirings.forEach((row) => {
        row.row_hash = computeImportRowHash(row);
        if (!deduped.has(row.row_hash)) deduped.set(row.row_hash, row);
      });
      imp().airingsRows = [...deduped.values()];
      if(state.client && App.data.fetchApprovedReportOnlyRows) {
        const approved=await App.data.fetchApprovedReportOnlyRows();
        const byKey=new Map();
        for(const row of approved) {
          const key=App.data.importNaturalKey(row);
          if(!byKey.has(key))byKey.set(key,[]);
          byKey.get(key).push(row);
        }
        for(const row of imp().airingsRows) {
          if(isNonSpecificRow(row))continue;
          const prior=byKey.get(App.data.importNaturalKey(row))||[];
          if(prior.length!==1)continue;
          if(App.data.reportOnlyEvidenceKey(prior[0])===App.data.reportOnlyEvidenceKey(row)) approveReportOnlyImportRow(row,prior[0].match_reason);
          else {
            unlinkImportedMatchRow(row);
            row.match_reason='A previously reviewed report-only airing has changed. Review the revised source before importing.';
          }
        }
      }
      imp().driveRows = deriveRollups(imp().airingsRows);
      imp().rawAccountingSummaries = buildAccountingSummaryRows();

      const matchedCount = getMatchedRows().length;
      const unmatchedCount = getUnmatchedRows().length;
      const importableRows = matchedCount;
      const missingReportTotals = 0;
      const unreconciledFiles = filesWithReconciliationDifferences();
      if (imp().airingsRows.length) {
        imp().warnings.unshift(`The importer found ${utils.formatCount(imp().airingsRows.length)} parsed row${imp().airingsRows.length === 1 ? '' : 's'}: ${utils.formatCount(importableRows)} importable matched/non-specific/report-only row${importableRows === 1 ? '' : 's'} and ${utils.formatCount(unmatchedCount)} quarantined row${unmatchedCount === 1 ? '' : 's'} that will NOT be written until linked, approved as report-only, or explicitly marked non-specific.`);
      }
      renderAll();
      const legacyFiles = imp().fileSummaries.filter((item) => item.detectedFormat === 'legacy_pbs_break_report').length;
      const legacyNote = legacyFiles ? ` ${utils.formatCount(legacyFiles)} legacy PBS Break Report file${legacyFiles === 1 ? '' : 's'} detected.` : '';
      const totalsNote = unreconciledFiles.length
        ? ` Raw CSV totals still show differences for ${utils.formatCount(unreconciledFiles.length)} file${unreconciledFiles.length === 1 ? '' : 's'}.`
        : ' Raw CSV totals reconcile exactly.';
      setStatus(`Preview ready: ${utils.formatCount(importableRows)} matched/non-specific/report-only row${importableRows === 1 ? '' : 's'} can be imported. ${utils.formatCount(unmatchedCount)} quarantined row${unmatchedCount === 1 ? '' : 's'} will not be written.${legacyNote}${totalsNote}`);
      setResultBanner(`Preview ready: ${utils.formatCount(importableRows)} matched/non-specific/report-only row${importableRows === 1 ? '' : 's'} can be imported. ${utils.formatCount(unmatchedCount)} quarantined row${unmatchedCount === 1 ? '' : 's'} will not be written until linked, approved as report-only, or explicitly marked non-specific.${legacyNote}${totalsNote}`);
    } catch (error) {
      console.error(error);
      const message = error?.message || 'Report analysis failed.';
      imp().error = message;
      setStatus(message, 'warn');
      setNotice(message, 'warn');
    } finally {
      imp().loading = false;
    }
  }


  function filesMissingReportTotals() {
    return [];
  }

  function hasMissingReportTotals() {
    return filesMissingReportTotals().length > 0;
  }

  function filesWithReconciliationDifferences() {
    return imp().fileSummaries.filter((item) => Number(item.normalizedRows || 0) > 0 && Number(item.reportTotalDollarsInput || 0) > 0 && Math.abs(Number(item.reportDifferenceDollars || 0)) >= 0.01);
  }

  function hasBlockingReconciliationIssues() {
    return hasMissingReportTotals() || filesWithReconciliationDifferences().length > 0;
  }

  function updateRowsForFileSummary(summary = null) {
    if (!summary?.fileKey) return;
    const rows = imp().airingsRows.filter((row) => row.source_file_key === summary.fileKey);
    assignDriveRangesForFile(rows, summary);
    updateFileSummaryReconciliation(summary);
    imp().driveRows = deriveRollups(imp().airingsRows);
    imp().rawAccountingSummaries = buildAccountingSummaryRows();
  }

  function setManualReportTotalForFile(fileKey = '', rawValue = '') {
    return;
    const summary = fileSummaryByKey(fileKey);
    if (!summary) return;
    const parsed = parseMoney(rawValue);
    summary.reportTotalDollarsInput = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : '';
    const totals = { ...storedReportTotals() };
    if (summary.reportTotalDollarsInput) totals[fileKey] = summary.reportTotalDollarsInput;
    else delete totals[fileKey];
    saveStoredReportTotals(totals);
    updateRowsForFileSummary(summary);
    renderAll();
    const diff = Number(summary.reportDifferenceDollars || 0) || 0;
    const message = summary.reportTotalDollarsInput
      ? `Stored report total ${utils.formatMoney(summary.reportTotalDollarsInput)} for ${summary.fileName}.${Math.abs(diff) >= 0.01 ? ` Raw CSV difference currently ${utils.formatMoney(diff)}.` : ' Import now reconciles exactly.'}`
      : `Cleared the report total for ${summary.fileName}.`;
    setStatus(message, Math.abs(diff) >= 0.01 ? 'warn' : '');
    setResultBanner(message, Math.abs(diff) >= 0.01 ? 'warn' : '');
  }

  function clearBatch(options = {}) {
    imp().rawFiles = [];
    imp().fileSummaries = [];
    imp().airingsRows = [];
    imp().driveRows = [];
    imp().warnings = [];
    imp().rawAccountingRows = [];
    imp().rawAccountingSummaries = [];
    imp().error = '';
    imp().lastAnalyzedAt = '';
    imp().lastImportResult = null;
    if (!options.preserveBanner) setResultBanner('');
    if (els.importFileInput) els.importFileInput.value = '';
    renderAll();
    if (options.resultBanner) setResultBanner(options.resultBanner, options.resultTone || '');
    setStatus(options.statusMessage || 'Batch cleared.', options.statusTone || '');
  }

  function setImportInProgress(isWorking = false) {
    imp().importInProgress = Boolean(isWorking);
    renderActions();
  }

  function openImportAiringReview(rows, successMessage, tone, quarantinedCount=0) {
    const dates = [...new Set(rows.map(row=>reconciliationDate(row)).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    if (!dates.length) return false;
    const token = utils.makeId('review');
    sessionStorage.setItem('wnmu-import-review:'+token, JSON.stringify(dates));
    const dialog = document.createElement('dialog');
    dialog.style.cssText='width:min(1200px,95vw);max-width:95vw;height:90vh;max-height:90vh;padding:12px;border:1px solid #aebfc7;border-radius:8px;';
    dialog.innerHTML='<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap"><strong>Import / airing reconciliation</strong><span data-review-count role="status">Checking saved calendar…</span><div><button type="button" class="ghost" data-review-defer>Leave review pending</button> <button type="button" class="primary" data-review-finish disabled>Finish import review</button></div></div><iframe title="Import airing reconciliation" style="width:100%;height:calc(100% - 56px);border:0;margin-top:8px"></iframe>';
    const frame=dialog.querySelector('iframe'), finish=dialog.querySelector('[data-review-finish]'), status=dialog.querySelector('[data-review-count]');
    let remaining=null;
    const receive=event=>{
      if(event.origin!==window.location.origin||event.source!==frame.contentWindow||event.data?.type!=='wnmu-import-review-status'||event.data.token!==token)return;
      const n=event.data.remaining;
      if(!Number.isInteger(n)||n<0)return;
      remaining=n;finish.disabled=n!==0||quarantinedCount>0;status.textContent=(n?n+' unresolved airing finding'+(n===1?'':'s'):'Airing reconciliation passed')+(quarantinedCount?' · '+quarantinedCount+' title matches still pending in import batch':'');
    };
    window.addEventListener('message',receive);
    async function closeReview(complete) {
      if(complete&&(remaining!==0||quarantinedCount>0))return;
      window.removeEventListener('message',receive);
      sessionStorage.removeItem('wnmu-import-review:'+token);
      dialog.close();dialog.remove();
      const message=successMessage+(complete?' Airing reconciliation passed.':' Airing review is pending; use Data Health or reimport to continue.');
      setResultBanner(message,complete?tone:'warn');
      setStatus(message,complete?tone:'warn');
      // Review actions can update the schedule; refresh the local cache before edits.
      try { await App.schedulingUi?.loadSchedules?.(); await App.schedulingUi?.refreshImportedAiringMarkers?.(); }
      catch(error){setNotice('Results saved; reload the app to refresh the calendar. '+(error.message||error),'warn');}
      if(complete)promptToClearBatchAfterImport(message,tone);
    }
    finish.addEventListener('click',()=>void closeReview(true));
    dialog.querySelector('[data-review-defer]').addEventListener('click',()=>void closeReview(false));
    dialog.addEventListener('cancel',e=>{e.preventDefault();void closeReview(false);});
    document.body.append(dialog);
    dialog.showModal();
    frame.src='reports.html?report=preflight&importReview='+encodeURIComponent(token);
    return true;
  }

  function promptToClearBatchAfterImport(successMessage = '', tone = 'success') {
    if (!imp().airingsRows?.length) return;
    const shouldClear = window.confirm('Import/reimport finished. Clear the current batch now?\n\nPress Enter/OK to clear it, or Cancel to keep the batch on screen.');
    if (!shouldClear) return;
    clearBatch({
      preserveBanner: true,
      resultBanner: successMessage || 'Import/reimport finished and the current batch was cleared.',
      resultTone: tone || 'success',
      statusMessage: 'Import/reimport finished and the current batch was cleared.',
      statusTone: tone || 'success'
    });
  }

  function rowsToCsv(rows = []) {
    if (!rows.length) return '';
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    const encode = (value) => {
      const text = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    return [
      keys.map(encode).join(','),
      ...rows.map((row) => keys.map((key) => encode(row[key])).join(','))
    ].join('\n');
  }

  function downloadCsv(filename, rows) {
    if (!rows.length) {
      setNotice('There are no normalized rows to export yet.', 'warn');
      return;
    }
    const csv = rowsToCsv(rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function refreshTableStatus(options = {}) {
    if (!state.client) return;
    try {
      imp().tableStatus = await App.data.probeImportTables();
      imp().ready = true;
      if (!options.silent) renderAll();
    } catch (error) {
      console.error(error);
      imp().tableStatus = [];
      imp().warnings.push(`Table probe failed: ${error?.message || error}`);
      if (!options.silent) renderAll();
    }
  }



  async function buildSchedulerFromCurrentBatch() {
    if (!App.auth.canEdit()) {
      setResultBanner('Archive schedule reconstruction is admin-only.', 'warn');
      return;
    }
    if (filesWithReconciliationDifferences().length) {
      setResultBanner(`Fix the raw CSV reconciliation difference for ${utils.formatCount(filesWithReconciliationDifferences().length)} file${filesWithReconciliationDifferences().length === 1 ? '' : 's'} before reconstructing archive schedules.`, 'warn');
      return;
    }
    const allRows = Array.isArray(imp().airingsRows) ? imp().airingsRows.slice() : [];
    const matchedRows = getImportableRows();
    const quarantinedCount = allRows.length - matchedRows.length;
    if (!allRows.length) {
      setResultBanner('No imported airings are available for archive schedule reconstruction yet.', 'warn');
      return;
    }
    if (!matchedRows.length) {
      setResultBanner(`No matched/importable airings are available for archive schedule reconstruction. ${utils.formatCount(quarantinedCount)} quarantined row${quarantinedCount === 1 ? '' : 's'} must be linked or marked non-specific first.`, 'warn');
      return;
    }
    const proceed = window.confirm('Archive schedule reconstruction is separate from Results Import.\n\nThis action may create missing historical fundraiser calendars from the current report batch. It will NOT merge duplicate schedules, refresh existing placements, or replace existing program titles.\n\nClick OK to continue or Cancel to make no schedule changes.');
    if (!proceed) {
      setResultBanner('Archive schedule reconstruction cancelled. No schedule changes were made.', 'warn');
      return;
    }
    const summary = await App.schedulingUi?.buildSchedulesFromImportedReports?.({
      rows: matchedRows,
      activateFirst: true,
      allowDuplicateMerges: false,
      allowCreateMissing: true,
      allowRefreshPlacements: false,
      allowTitleUpdates: false,
      rebuild: false
    });
    if (summary) {
      const diag = summary.diagnostics || {};
      const extra = summary.skippedRows
        ? ` ${utils.formatCount(summary.skippedRows)} matched row${summary.skippedRows === 1 ? '' : 's'} could not be placed${(diag.noLibraryMatch || diag.badDate || diag.badTime) ? ` (${utils.formatCount(diag.noLibraryMatch || 0)} no library match, ${utils.formatCount(diag.badDate || 0)} bad date, ${utils.formatCount(diag.badTime || 0)} bad time)` : ''}.`
        : '';
      const quarantineNote = quarantinedCount ? ` ${utils.formatCount(quarantinedCount)} quarantined row${quarantinedCount === 1 ? '' : 's'} were not used.` : '';
      setResultBanner(`Archive schedule reconstruction finished: ${utils.formatCount(summary.schedulesCreated || 0)} calendar${Number(summary.schedulesCreated || 0) === 1 ? '' : 's'} created and ${utils.formatCount(summary.placementsCreated || 0)} placement${Number(summary.placementsCreated || 0) === 1 ? '' : 's'} added. Existing schedules were not merged or refreshed.${extra}${quarantineNote}`);
    }
  }

  async function verifyLastImportBatch() {
    const batchId = utils.normalizeText(imp().importBatchId);
    if (!batchId) return null;
    const { data, error } = await state.client
      .from(App.constants.AIRINGS_TABLE)
      .select('id,air_date,air_time,aired_at,dollars,pledge_count,import_batch_id,source_file_name')
      .eq('import_batch_id', batchId);
    if (error) throw error;
    const rows = Array.isArray(data) ? data : [];
    return {
      rows,
      count: rows.length,
      missingDateCount: rows.filter((row) => !row.air_date && !row.aired_at).length,
      totalDollars: rows.reduce((sum, row) => sum + (Number(row.dollars || 0) || 0), 0),
      totalPledges: rows.reduce((sum, row) => sum + (Number(row.pledge_count || 0) || 0), 0)
    };
  }

  async function importToSupabase() {
    if (!App.auth.canEdit()) {
      setNotice('Direct import is admin-only. Export the normalized CSV if you need a handoff first.', 'warn');
      setStatus('Direct import is admin-only.', 'warn');
      setResultBanner('Direct import is admin-only. Sign in as an admin before writing matched rows to Supabase.', 'warn');
      return;
    }
    if (filesWithReconciliationDifferences().length) {
      const count = filesWithReconciliationDifferences().length;
      const message = `Fix the raw CSV reconciliation difference for ${utils.formatCount(count)} file${count === 1 ? '' : 's'} before importing.`;
      setStatus(message, 'warn');
      setNotice(message, 'warn');
      setResultBanner(message, 'warn');
      return;
    }
    if (!imp().airingsRows.length) {
      setNotice('There is nothing to import yet.', 'warn');
      setResultBanner('There is nothing to import yet. Load a PBS Break Report Excel or CSV file first.', 'warn');
      return;
    }
    const allRows = Array.isArray(imp().airingsRows) ? imp().airingsRows.slice() : [];
    const importableRows = getImportableRows();
    const quarantinedCount = allRows.length - importableRows.length;
    const quarantinedDollarTotal = getQuarantinedDollarTotal();
    if (!allRows.length) {
      const message = 'No imported rows are available for direct import yet. Load a PBS Break Report Excel or CSV file first.';
      setStatus(message, 'warn');
      setNotice(message, 'warn');
      setResultBanner(message, 'warn');
      return;
    }
    if (!importableRows.length) {
      const message = `No matched/importable rows are available for direct import. ${utils.formatCount(quarantinedCount)} quarantined row${quarantinedCount === 1 ? '' : 's'} must be linked or explicitly marked non-specific before writing to Supabase.`;
      setStatus(message, 'warn');
      setNotice(message, 'warn');
      setResultBanner(message, 'warn');
      return;
    }
    setImportInProgress(true);
    setStatus(`Importing or reimporting ${utils.formatCount(importableRows.length)} matched/non-specific/report-only airing rows to Supabase…`);
    setResultBanner(`Importing or reimporting ${utils.formatCount(importableRows.length)} matched/non-specific/report-only airing rows. ${utils.formatCount(quarantinedCount)} quarantined row${quarantinedCount === 1 ? '' : 's'} will NOT be written${quarantinedDollarTotal > 0 ? ` (${utils.formatMoney(quarantinedDollarTotal)} held out)` : ''}. Existing rows from earlier reports will be updated if dollars or pledges changed, otherwise skipped. Results Import never creates, merges, repairs, or changes fundraiser schedules.`);
    try {
      const summary = await App.data.importNormalizedRows({
        airingsRows: importableRows,
        driveRows: []
      });
      imp().lastImportResult = { ...summary, skippedUnmatched: quarantinedCount, unmatchedImported: 0 };
      imp().lastImportedAt = new Date().toISOString();
      await refreshTableStatus({ silent: true });
      await refreshExistingUnlinkedRows({ silent: true });
      // Results Import changes the exact airing evidence used by scheduler green/blue
      // markers. Invalidate and rebuild those caches immediately so calendar state does
      // not lag behind the dollars that were just written.
      await App.schedulingUi?.refreshImportedAiringMarkers?.();
      renderAll();
      let verification = null;
      try {
        verification = await verifyLastImportBatch();
      } catch (verifyError) {
        console.warn('Import verification query failed:', verifyError);
      }
      const updatedDuplicateCount = Number(summary.airings.updatedDuplicates || 0) || 0;
      let success = `Imported/updated ${utils.formatCount(summary.airings.written)} matched/non-specific/report-only airing row${summary.airings.written === 1 ? '' : 's'} in Supabase. ${utils.formatCount(updatedDuplicateCount)} existing row${updatedDuplicateCount === 1 ? '' : 's'} matched a prior report and were updated instead of duplicated. ${utils.formatCount(summary.airings.skippedDuplicates || 0)} unchanged duplicate row${(summary.airings.skippedDuplicates || 0) === 1 ? '' : 's'} were skipped automatically. ${utils.formatCount(quarantinedCount)} quarantined row${quarantinedCount === 1 ? '' : 's'} were not written${quarantinedDollarTotal > 0 ? ` (${utils.formatMoney(quarantinedDollarTotal)} held out)` : ''}. Results Import did not create, merge, repair, or change any fundraiser schedule.`;
      if (verification && summary.airings.written > 0) {
        const verificationText = ` Verified in Supabase for this batch: ${utils.formatCount(verification.count)} row${verification.count === 1 ? '' : 's'}, ${utils.formatMoney(verification.totalDollars)}, ${utils.formatCount(verification.totalPledges)} pledge${verification.totalPledges === 1 ? '' : 's'}.`;
        success += verificationText;
        if (verification.missingDateCount > 0) {
          success += ` WARNING: ${utils.formatCount(verification.missingDateCount)} imported row${verification.missingDateCount === 1 ? '' : 's'} still lack an air date; check the report parser before using these totals.`;
        }
      }
      const finalTone = verification?.missingDateCount ? 'warn' : 'success';
      setStatus(success);
      setResultBanner(success, finalTone);
      setNotice(success, finalTone);
      await App.performanceUi?.refreshData({ silent: true });
      App.performanceUi?.renderAll();
      setImportInProgress(false);
      try {
        if (!openImportAiringReview(importableRows, success, finalTone, quarantinedCount) && !quarantinedCount) promptToClearBatchAfterImport(success, finalTone);
      } catch (reviewError) {
        const message=success+' Airing review could not open. Results were saved; use Data Health. '+(reviewError.message||reviewError);
        setResultBanner(message,'warn');setStatus(message,'warn');
      }
    } catch (error) {
      console.error(error);
      const message = error?.message || 'Supabase import failed.';
      setStatus(message, 'warn');
      setNotice(message, 'warn');
      setResultBanner(`Import failed. No rows were written. ${message}`, 'warn');
    } finally {
      if (imp().importInProgress) setImportInProgress(false);
    }
  }

  function renderSummary() {
    if (!els.importSummaryGrid) return;
    const values = [
      utils.formatCount(imp().rawFiles.length),
      utils.formatCount(imp().fileSummaries.reduce((sum, item) => sum + (item.parsedRows || 0), 0)),
      utils.formatCount(imp().airingsRows.length),
      utils.formatCount(imp().driveRows.length)
    ];
    [...els.importSummaryGrid.querySelectorAll('.performance-stat-value')].forEach((el, index) => {
      el.textContent = values[index] || '0';
    });
  }

  function renderTableStatus() {
    if (!els.importTableStatus || !els.importTablePill) return;
    if (!imp().tableStatus.length) {
      els.importTableStatus.innerHTML = '<div class="import-table-status-compact">No table probe yet.</div>';
      els.importTablePill.textContent = 'Pending probe';
      return;
    }
    const readableCount = imp().tableStatus.filter((item) => item.readable).length;
    const writableCount = imp().tableStatus.filter((item) => item.writable && item.readable && !item.error).length;
    const badItems = imp().tableStatus.filter((item) => !item.readable || item.error);
    els.importTablePill.textContent = badItems.length ? 'Check tables' : 'Ready';
    const statusText = `${utils.formatCount(readableCount)} of ${utils.formatCount(imp().tableStatus.length)} import tables readable; ${utils.formatCount(writableCount)} writable table${writableCount === 1 ? '' : 's'} available.`;
    const badText = badItems.length ? ` ${badItems.map((item) => `${item.tableName}: ${item.error || 'unreadable'}`).join(' | ')}` : '';
    els.importTableStatus.innerHTML = `<div class="import-table-status-compact ${badItems.length ? 'bad' : ''}">${escape(statusText + badText)}</div>`;
  }

  function renderWarnings() {
    if (!els.importWarningList) return;
    const warnings = [...new Set(imp().warnings.filter(Boolean))];
    if (imp().lastImportResult) {
      warnings.unshift(`Last import wrote ${utils.formatCount(imp().lastImportResult.airings.written)} matched/non-specific/report-only airings rows, skipped ${utils.formatCount(imp().lastImportResult.airings.skippedDuplicates || 0)} duplicates, and held ${utils.formatCount(imp().lastImportResult.skippedUnmatched || 0)} quarantined row${(imp().lastImportResult.skippedUnmatched || 0) === 1 ? '' : 's'} out of Supabase. Fundraiser rollups remain derived only from written rows.`);
    }
    if (!warnings.length) {
      els.importWarningList.innerHTML = '';
      return;
    }
    els.importWarningList.innerHTML = warnings.map((warning) => `<div class="import-warning-item">${escape(warning)}</div>`).join('');
  }

  function renderFileAudit() {
    if (!els.importFileBody || !els.importFilePill) return;
    els.importFilePill.textContent = imp().fileSummaries.length ? `${utils.formatCount(imp().fileSummaries.length)} files` : 'No files';
    if (!imp().fileSummaries.length) {
      els.importFileBody.innerHTML = '<tr><td colspan="7" class="placeholder-row">No reports analyzed yet.</td></tr>';
      return;
    }
    els.importFileBody.innerHTML = imp().fileSummaries.map((item) => {
      const diff = Number(item.reportDifferenceDollars || 0);
      const diffWarn = Number.isFinite(diff) && Math.abs(diff) >= 0.01;
      const reportValue = Number(item.reportTotalDollarsInput || 0) > 0 ? utils.formatMoney(item.reportTotalDollarsInput) : '';
      const dateRange = item.detectedStartDate && item.detectedEndDate
        ? `${utils.formatDate(item.detectedStartDate)} – ${utils.formatDate(item.detectedEndDate)}${Number(item.fundraiserClusterCount || 0) > 1 ? ` (${utils.formatCount(item.fundraiserClusterCount)} clusters)` : ''}`
        : '—';
      const detailBits = [
        item.sheetName ? `<span><strong>Tab</strong> ${escape(item.sheetName)}</span>` : '',
        item.delimiter ? `<span><strong>Delimiter</strong> ${escape(item.delimiter)}</span>` : '',
        item.detectedFormat ? `<span><strong>Format</strong> ${escape(item.detectedFormat)}</span>` : ''
      ].filter(Boolean).join('');
      const warnings = (item.warnings || []).join(' | ') || '—';
      return `
      <tr class="import-file-main-row">
        <td class="import-file-name-cell">${escape(item.fileName)}</td>
        <td class="import-file-details-cell"><div class="import-file-details-stack">${detailBits || '<span>—</span>'}</div></td>
        <td>${escape(item.parsedRows)}</td>
        <td>${escape(item.normalizedRows)}</td>
        <td>${escape(dateRange)}</td>
        <td class="import-file-issues-cell">${escape(warnings)}</td>
        <td><div class="import-report-total-cell"><div class="mini-label">Full report total</div><input type="text" class="import-report-total-input" data-file-key="${escape(item.fileKey || '')}" value="${escape(reportValue)}" placeholder="Full total" title="Enter the full report total from the original report. The app calculates Non-specific dollars automatically."></div></td>
      </tr>
      <tr class="import-file-money-row">
        <td colspan="7">
          <div class="import-file-money-grid">
            <span><strong>Program $</strong> ${escape(utils.formatMoney(item.rawProgramSpecificTotalDollars || 0))}</span>
            <span><strong>Non-specific $</strong> ${escape(utils.formatMoney(item.rawNonSpecificTotalDollars || 0))}</span>
            <span><strong>File total $</strong> ${escape(utils.formatMoney(item.rawFileTotalDollars || 0))}</span>
            <span class="${diffWarn ? 'import-diff-warn' : ''}"><strong>Difference</strong> ${item.reportDifferenceDollars == null ? '—' : escape(utils.formatMoney(item.reportDifferenceDollars))}</span>
          </div>
        </td>
      </tr>`;
    }).join('');
  }


  function renderAccountingLedger() {
    if (els.importAccountingPill) els.importAccountingPill.textContent = imp().rawAccountingRows.length ? `${utils.formatCount(imp().rawAccountingRows.length)} rows` : 'No rows';
    if (els.importAccountingSummaryBody) {
      const summaries = imp().rawAccountingSummaries || [];
      if (!summaries.length) {
        els.importAccountingSummaryBody.innerHTML = '<tr><td colspan="8" class="placeholder-row">No accounting ledger yet.</td></tr>';
      } else {
        els.importAccountingSummaryBody.innerHTML = summaries.map((item) => {
          const diffNorm = Number(item.rawVsNormalizedDifference || 0);
          const diffMatch = Number(item.rawVsMatchedDifference || 0);
          return `
          <tr>
            <td>${escape(item.fileName || 'Imported file')}</td>
            <td>${escape(utils.formatMoney(item.rawTotalDollars || 0))}</td>
            <td>${escape(utils.formatMoney(item.normalizedTotalDollars || 0))}</td>
            <td>${escape(utils.formatMoney(item.matchedTotalDollars || 0))}</td>
            <td>${escape(utils.formatMoney(item.unmatchedTotalDollars || 0))}</td>
            <td>${escape(utils.formatMoney(item.rawNonSpecificDollars || 0))}</td>
            <td class="${Math.abs(diffNorm) >= 0.01 ? 'import-diff-warn' : ''}">${escape(utils.formatMoney(diffNorm || 0))}</td>
            <td class="${Math.abs(diffMatch) >= 0.01 ? 'import-diff-warn' : ''}">${escape(utils.formatMoney(diffMatch || 0))}</td>
          </tr>`;
        }).join('');
      }
    }
    if (els.importAccountingBody) {
      const rows = (imp().rawAccountingRows || []).filter((row) => row.rawCounted || row.note || row.matchState === 'unmatched');
      if (!rows.length) {
        els.importAccountingBody.innerHTML = '<tr><td colspan="12" class="placeholder-row">No accounting ledger yet.</td></tr>';
      } else {
        els.importAccountingBody.innerHTML = rows.slice(0, 250).map((row) => `
          <tr>
            <td>${escape(row.fileName || 'Imported file')}</td>
            <td>${escape(row.sourceRowNumber)}</td>
            <td>${escape(row.airDate || '—')}</td>
            <td>${escape(row.airTime || '—')}</td>
            <td>${escape(row.importedTitle || '—')}</td>
            <td>${escape(row.nola || '—')}</td>
            <td>${row.dollars == null ? '—' : escape(utils.formatMoney(row.dollars))}</td>
            <td>${row.pledges == null ? '—' : escape(row.pledges)}</td>
            <td>${escape(row.rawBucket || '—')}</td>
            <td>${escape(row.normalized || 'no')}</td>
            <td>${escape(row.matchState || '—')}</td>
            <td>${escape(row.note || '—')}</td>
          </tr>
        `).join('');
      }
    }
  }


  async function refreshExistingUnlinkedRows(options = {}) {
    imp().existingUnlinkedError = '';
    try {
      const rows = await App.data.fetchUnlinkedImportedAirings();
      imp().existingUnlinkedRows = (rows || []).map((row) => normalizeExistingUnlinkedRow(row));
    } catch (error) {
      imp().existingUnlinkedRows = [];
      imp().existingUnlinkedError = error?.message || String(error);
      if (!options.silent) setNotice(`Could not load quarantined imported rows. ${imp().existingUnlinkedError}`, 'warn');
    }
    renderExistingUnlinkedRows();
  }


  function buildMergedMetricConflictRows() {
    const rows = Array.isArray(state.rawRows) ? state.rawRows.filter(Boolean) : [];
    const groups = new Map();
    rows.forEach((row, index) => {
      const key = App.programFilters?.identityKey?.(row) || `row:${index}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    });

    const conflicts = [];
    [...groups.entries()].forEach(([key, group]) => {
      if (!Array.isArray(group) || group.length < 2) return;
      const merged = (App.programFilters?.collapseRows?.(group, { statusPreference: 'all' }) || [])[0] || {};
      const avg = Number(derive.avgPerFundraiser(merged) || 0) || 0;
      const total = Number(derive.totalRaised(merged) || 0) || 0;
      if (!(avg > 0) || total !== 0) return;

      const positiveTotalSource = group
        .map((row) => Number(derive.totalRaised(row) || 0) || 0)
        .filter((value) => value > 0)
        .sort((a, b) => b - a)[0] || 0;
      const positiveAvgSource = group
        .map((row) => Number(derive.avgPerFundraiser(row) || 0) || 0)
        .filter((value) => value > 0)
        .sort((a, b) => b - a)[0] || 0;
      const fundraiserCount = Math.max(0, ...group
        .map((row) => Number(utils.firstNonEmpty(row?.fundraiser_count, row?.drive_count, row?.fundraiser_total, row?.drive_total, row?.airing_count, row?.aired_count, row?.times_aired, row?.total_airings, 0)) || 0)
        .filter((value) => Number.isFinite(value)));

      conflicts.push({
        id: `merged-metric-conflict:${key}`,
        row_hashes: [],
        imported_program_title: derive.title(merged) || 'Untitled library row',
        matched_library_title: derive.title(merged) || '',
        nola_code: derive.nola(merged) || '',
        air_date: '—',
        air_time: '—',
        dollars: 0,
        reason_text: `Merged library title conflict: Avg $ / event is ${utils.formatMoney(avg)} while Total $ is ${utils.formatMoney(total)}. Review the merged source rows before trusting this title in the library list.`,
        source_file_name: `${utils.formatCount(group.length)} merged library rows`,
        sample_source_rows: group.slice(0, 8).map((row) => ({ ...row })),
        raw: {
          ...merged,
          __conflict_type: 'merged_metric_zero_total',
          __positive_source_total: positiveTotalSource,
          __positive_source_avg: positiveAvgSource,
          __group_size: group.length,
          __max_fundraiser_count: fundraiserCount
        },
        program_id: derive.programId(merged) || null,
        pending_link_program_id: String(derive.programId(merged) || ''),
        review_kind: 'merged_metric_conflict'
      });
    });

    return conflicts.sort((a, b) => utils.compareText(a.imported_program_title, b.imported_program_title));
  }

  async function refreshSuspectRows(options = {}) {
    imp().suspectRowsError = '';
    try {
      if (App.performanceUi?.refreshData) await App.performanceUi.refreshData({ silent: true });
      const analyticsRows = (App.performanceUi?.getExcludedReviewRows?.() || []).map((row) => ({ ...row }));
      const mergedMetricConflicts = buildMergedMetricConflictRows();
      imp().suspectRows = analyticsRows.concat(mergedMetricConflicts);
      const validIds = new Set((imp().suspectRows || []).map((row) => row.id));
      imp().suspectLinkSelections = Object.fromEntries(Object.entries(imp().suspectLinkSelections || {}).filter(([id]) => validIds.has(id)));
    } catch (error) {
      imp().suspectRows = [];
      imp().suspectRowsError = error?.message || String(error);
      if (!options.silent) setNotice(`Could not load excluded suspect rows. ${imp().suspectRowsError}`, 'warn');
    }
    renderSuspectRows();
  }

  async function updateImportedRowsByHashes(rowHashes = [], payload = {}) {
    const hashes = [...new Set((Array.isArray(rowHashes) ? rowHashes : []).filter(Boolean))];
    await App.data.assertImportedAiringsDeletable(hashes);
    const current=await App.data.fetchImportedAirings();
    if(current.some(row=>hashes.includes(String(row.row_hash||''))&&(Number(row.dollars||0)!==0||Number(row.pledge_count||0)!==0)))throw Error('This selection includes financial results. Correct the match or keep as report-only; no rows were deleted.');
    for (const rowHash of hashes) {
      const response = await App.data.updateImportedAiringByHash(rowHash, payload);
      if (response.error) throw response.error;
    }
  }

  async function deleteImportedRowsByHashes(rowHashes = []) {
    const hashes = [...new Set((Array.isArray(rowHashes) ? rowHashes : []).filter(Boolean))];
    for (const rowHash of hashes) {
      const response = await App.data.deleteImportedAiringByHash(rowHash);
      if (response.error) throw response.error;
    }
  }


  function filteredSuspectRows() {
    const rows = imp().suspectRows || [];
    const needle = utils.normalizeLookupKey(imp().suspectFilterText || '');
    if (!needle) return rows;
    return rows.filter((row) => utils.normalizeLookupKey([
      row.imported_program_title,
      row.nola_code,
      row.air_date,
      row.air_time,
      row.source_file_name,
      row.reason_text,
      row.matched_library_title
    ].join(' ')).includes(needle));
  }

  function renderSuspectPreview() {
    if (!els.importSuspectPreview) return;
    const rows = imp().suspectRows || [];
    const selected = rows.find((row) => row.id === imp().selectedSuspectId) || filteredSuspectRows()[0] || null;
    if (!selected) {
      els.importSuspectPreview.innerHTML = 'Choose a suspect row to inspect the imported fields and review exactly why analytics excluded it.';
      return;
    }
    imp().selectedSuspectId = selected.id;
    const raw = selected.raw || {};
    const entries = Object.keys(raw)
      .filter((key) => raw[key] != null && raw[key] !== '' && !/^__/.test(key))
      .sort(utils.compareText)
      .slice(0, 24)
      .map((key) => `<div class="import-quarantine-preview-row"><dt>${escape(key.replace(/_/g, ' '))}</dt><dd>${escape(typeof raw[key] === 'object' ? JSON.stringify(raw[key]) : String(raw[key]))}</dd></div>`)
      .join('');
    const hashNote = selected.row_hashes?.length ? `${utils.formatCount(selected.row_hashes.length)} imported row${selected.row_hashes.length === 1 ? '' : 's'}` : 'No direct imported row hash available';
    els.importSuspectPreview.innerHTML = `
      <div class="import-quarantine-preview-head">
        <strong>${escape(selected.imported_program_title || 'Untitled imported row')}</strong>
        <span class="mini-chip">${escape(selected.nola_code || 'No NOLA')}</span>
        <span class="mini-chip">${escape(selected.air_date || 'No date')}</span>
        <span class="mini-chip">${escape(selected.source_file_name || 'No file')}</span>
      </div>
      <div class="muted">${escape(selected.reason_text || 'Excluded by analytics integrity rules')} · ${escape(hashNote)}</div>
      <dl class="import-quarantine-preview-grid">${entries || '<div class="placeholder-row">No imported fields were available for preview.</div>'}</dl>`;
  }

  function renderSuspectRows() {
    const allRows = imp().suspectRows || [];
    if (els.importSuspectPill) els.importSuspectPill.textContent = `${utils.formatCount(allRows.length)} rows`;
    const bodyEl = els.importSuspectBody;
    if (!bodyEl) return;
    if (imp().suspectRowsError) {
      bodyEl.innerHTML = `<tr><td colspan="8" class="placeholder-row">${escape(imp().suspectRowsError)}</td></tr>`;
      renderSuspectPreview();
      return;
    }
    const rows = filteredSuspectRows();
    if (!rows.length) {
      bodyEl.innerHTML = '<tr><td colspan="8" class="placeholder-row">No excluded suspect rows match this filter right now.</td></tr>';
      renderSuspectPreview();
      return;
    }
    if (!rows.some((row) => row.id === imp().selectedSuspectId)) imp().selectedSuspectId = rows[0]?.id || '';
    bodyEl.innerHTML = rows.slice(0, 80).map((row) => {
      const options = buildLibraryProgramOptions(row.imported_program_title || row.nola_code || '');
      const optionHtml = ['<option value="">Select a pledge title…</option>']
        .concat(options.map((entry) => `<option value="${escape(entry.value)}" ${String(row.pending_link_program_id || '') === String(entry.value) ? 'selected' : ''}>${escape(entry.label)}</option>`))
        .join('');
      const selectedClass = row.id === imp().selectedSuspectId ? ' import-quarantine-row-selected' : '';
      return `
      <tr class="import-quarantine-row${selectedClass}" data-suspect-id="${escape(row.id)}">
        <td>${escape(row.imported_program_title || '—')}</td>
        <td>${escape(row.nola_code || '—')}</td>
        <td>${escape(row.air_date || '—')}</td>
        <td>${escape(row.air_time || '—')}</td>
        <td>${row.dollars == null ? '—' : escape(utils.formatMoney(row.dollars))}</td>
        <td>${escape(row.reason_text || 'Excluded by analytics integrity rules')}</td>
        <td><select class="import-suspect-link-select" data-suspect-id="${escape(row.id)}" ${row.row_hashes?.length ? '' : 'disabled'}>${optionHtml}</select></td>
        <td>
          <div class="import-match-actions">
            <button type="button" class="ghost import-suspect-link-button" data-suspect-id="${escape(row.id)}" ${row.row_hashes?.length ? '' : 'disabled'}>Link selected title</button>
            <button type="button" class="ghost import-suspect-approve-button" data-suspect-id="${escape(row.id)}" ${row.row_hashes?.length ? '' : 'disabled'}>Keep unlinked</button>
            <button type="button" class="ghost import-suspect-delete-button" data-suspect-id="${escape(row.id)}" ${row.row_hashes?.length ? '' : 'disabled'}>Delete</button>
          </div>
        </td>
      </tr>`;
    }).join('');
    renderSuspectPreview();
  }

  function renderPreviewRows(rows, bodyEl, columns, emptyMessage, options = {}) {
    if (!bodyEl) return;
    if (!rows.length) {
      bodyEl.innerHTML = `<tr><td colspan="${columns.length}" class="placeholder-row">${escape(emptyMessage)}</td></tr>`;
      return;
    }
    bodyEl.innerHTML = rows.slice(0, 25).map((row) => {
      const rowClass = typeof options.rowClass === 'function' ? options.rowClass(row) : '';
      return `
      <tr class="${escape(rowClass)}">
        ${columns.map((column) => {
          if (typeof column.html === 'function') return `<td>${column.html(row[column.key], row)}</td>`;
          return `<td>${escape(column.format ? column.format(row[column.key], row) : row[column.key])}</td>`;
        }).join('')}
      </tr>`;
    }).join('');
  }


  function formatImportedAiredAt(row = {}) {
    const dateText = row.air_date ? utils.formatDate(row.air_date, '') : '';
    const timeText = row.air_time ? utils.formatTime(row.air_time, '') : '';
    if (dateText || timeText) return [dateText, timeText].filter(Boolean).join(' · ');
    return utils.formatDateTime(row.aired_at, '—');
  }

  function unmatchedTitleGroupKey(row) {
    return utils.normalizeLookupKey(row?.imported_program_title || row?.title || row?.nola_code || '');
  }

  function rowsForUnmatchedTitleGroup(rowOrHash) {
    const sourceRow = typeof rowOrHash === 'string'
      ? imp().airingsRows.find((row) => row.row_hash === rowOrHash)
      : rowOrHash;
    if (!sourceRow) return [];
    const groupKey = unmatchedTitleGroupKey(sourceRow);
    if (!groupKey) return sourceRow ? [sourceRow] : [];
    return imp().airingsRows.filter((row) => unmatchedTitleGroupKey(row) === groupKey);
  }

  function importMatchGroupKey(row = {}) {
    return [
      importStationKey(row.station || ''),
      importTitleKey(row.imported_program_title || row.program_title || row.title || ''),
      importNolaCodeKey(importedSourceCodeForRow(row) || '')
    ].join('|');
  }

  function rowsForImportMatchGroup(rowOrHash) {
    const sourceRow = typeof rowOrHash === 'string'
      ? imp().airingsRows.find((row) => row.row_hash === rowOrHash)
      : rowOrHash;
    if (!sourceRow) return [];
    const groupKey = importMatchGroupKey(sourceRow);
    return imp().airingsRows.filter((row) => importMatchGroupKey(row) === groupKey);
  }

  function removeRememberedAliasRulesForRows(rows = []) {
    const groups = (Array.isArray(rows) ? rows : []).map((row) => ({
      stationKey: importStationKey(row.station || ''),
      titleKey: importTitleKey(row.imported_program_title || row.program_title || row.title || ''),
      codeKey: importNolaCodeKey(importedSourceCodeForRow(row) || '')
    })).filter((group) => group.titleKey);
    if (!groups.length) return;
    const nextRules = getStoredAliasRules().filter((rule) => {
      const ruleTitleKey = importTitleKey(rule.importedTitle || '');
      const ruleStationKey = importStationKey(rule.station || '');
      const ruleCodeKey = importNolaCodeKey(rule.importedNola || rule.nola_code || '');
      return !groups.some((group) => {
        if (ruleTitleKey !== group.titleKey) return false;
        if (!(ruleStationKey === group.stationKey || ruleStationKey === '*')) return false;
        if (String(rule.matchScope || '').toLowerCase() === 'title') return true;
        return Boolean(ruleCodeKey && group.codeKey && ruleCodeKey === group.codeKey);
      });
    });
    saveStoredAliasRules(nextRules);
  }

  function approveReportOnlyImportRow(row, reason='Confirmed during import review: retain original report entry without a library or pledge schedule link.') {
    unlinkImportedMatchRow(row);
    row.nola_code=null;
    row.match_method='approved_unlinked';
    row.match_reason=reason;
    row.is_manual_match=false;
    row.row_hash=computeImportRowHash(row);
    return row;
  }
  function unlinkImportedMatchRow(row = {}) {
    const importedTitle = utils.normalizeText(row.imported_program_title || row.program_title || row.title || '');
    const sourceCode = importedSourceCodeForRow(row);
    const importedNola = libraryNolaForImport(row.imported_nola_code || sourceCode || '');
    row.program_id = null;
    row.pledge_program_id = null;
    row.matched_library_title = null;
    row.manual_match_program_id = null;
    row.manual_match_label = '';
    row.pending_manual_match_program_id = '';
    row.pending_manual_match_label = '';
    row.title = importedTitle || null;
    row.program_title = importedTitle || null;
    row.nola_code = importedNola || null;
    row.imported_nola_code = importedNola || null;
    row.source_report_code = isReportOnlyProgramCode(sourceCode) ? sourceCode : (row.source_report_code || null);
    row.match_method = 'manual_unlinked';
    row.match_reason = 'Library match unlinked manually in import review';
    row.title_mismatch_flag = false;
    row.pending_persist_match_rule = false;
    row.row_hash = computeImportRowHash(row);
  }

  function unlinkCurrentImportMatch(rowHash = '') {
    if (!App.auth.canEdit()) {
      setNotice('Sign in as admin to unlink imported library matches.', 'warn');
      return 0;
    }
    const sourceRow = imp().airingsRows.find((row) => row.row_hash === rowHash) || null;
    if (!sourceRow) {
      setNotice('That imported row is no longer in the current report batch.', 'warn');
      return 0;
    }
    const matchedRows = rowsForImportMatchGroup(sourceRow).filter((row) => isImportMatched(row) && !isNonSpecificRow(row));
    if (!matchedRows.length) {
      setNotice('That imported title group no longer has a library match to unlink.', 'warn');
      return 0;
    }
    const importedTitle = utils.normalizeText(sourceRow.imported_program_title || sourceRow.program_title || sourceRow.title || 'Imported title');
    const matchedTitles = [...new Set(matchedRows.map((row) => utils.normalizeText(row.matched_library_title || row.program_title || row.title || '')).filter(Boolean))];
    const dates = matchedRows.map((row) => utils.normalizeText(row.air_date || '')).filter(Boolean).sort();
    const dateText = dates.length
      ? (dates[0] === dates[dates.length - 1] ? utils.formatDate(dates[0]) : `${utils.formatDate(dates[0])} – ${utils.formatDate(dates[dates.length - 1])}`)
      : 'No dated rows';
    const targetText = matchedTitles.length ? matchedTitles.join(', ') : 'the current library title';
    const proceed = window.confirm([
      `Unlink ${utils.formatCount(matchedRows.length)} imported ${importedTitle} row${matchedRows.length === 1 ? '' : 's'} from “${targetText}”?`,
      importedSourceCodeLabel(sourceRow),
      `Dates: ${dateText}`,
      '',
      'This keeps the imported report rows, dates, dollars, and pledges. It only removes the library association and moves these rows back to match review.',
      '',
      'Click OK to unlink the match or Cancel to leave it unchanged.'
    ].join('\n'));
    if (!proceed) {
      setNotice('Unlink cancelled. No imported matches were changed.', 'warn');
      return 0;
    }
    removeRememberedAliasRulesForRows(matchedRows);
    matchedRows.forEach(unlinkImportedMatchRow);
    recomputeImportManualMatchDerivedData();
    renderAll();
    const message = `Unlinked ${utils.formatCount(matchedRows.length)} ${importedTitle} row${matchedRows.length === 1 ? '' : 's'} from ${targetText}. The report dollars were kept and the rows now need a library match before import.`;
    setStatus(message, 'warn');
    setResultBanner(message, 'warn');
    setNotice(message, 'warn');
    return matchedRows.length;
  }

  function syncVisibleManualMatchControls(rowHash, programId = '') {
    const bodyEl = els.importUnmatchedBody;
    if (!bodyEl) return;
    rowsForUnmatchedTitleGroup(rowHash).forEach((row) => {
      const select = bodyEl.querySelector(`.import-manual-match-select[data-row-hash="${cssEscape(row.row_hash || '')}"]`);
      if (select && select.value !== String(programId || '')) select.value = String(programId || '');
    });
  }

  function recomputeImportManualMatchDerivedData() {
    imp().driveRows = deriveRollups(imp().airingsRows);
    imp().rawAccountingSummaries = buildAccountingSummaryRows();
  }

  function queueDeferredImportRender() {
    if (deferredImportRenderTimer) window.clearTimeout(deferredImportRenderTimer);
    if (deferredImportIdleHandle && window.cancelIdleCallback) window.cancelIdleCallback(deferredImportIdleHandle);
    deferredImportIdleHandle = null;
    deferredImportRenderTimer = window.setTimeout(() => {
      deferredImportRenderTimer = null;
      const run = () => {
        deferredImportIdleHandle = null;
        renderAll();
      };
      if (window.requestIdleCallback) {
        deferredImportIdleHandle = window.requestIdleCallback(run, { timeout: 1600 });
      } else {
        window.setTimeout(run, 250);
      }
    }, 180);
  }

  function renderAfterManualMatch(options = {}) {
    recomputeImportManualMatchDerivedData();
    renderSummary();
    renderAccountingLedger();
    renderUnmatchedRows();
    renderActions();
    if (options.deferFullRender !== false) queueDeferredImportRender();
  }

  function syncPendingManualMatch(rowHash, programId) {
    const targetId = String(programId || '').trim();
    const rows = rowsForUnmatchedTitleGroup(rowHash);
    rows.forEach((row) => {
      row.pending_manual_match_program_id = targetId || '';
      const targetRow = targetId
        ? importLibraryRows().find((candidate) => String(derive.programId(candidate) || '') === targetId)
        : null;
      row.pending_manual_match_label = targetRow ? (derive.title(targetRow) || '') : '';
    });
  }

  function applyManualMatchToRows(rows = [], programId, options = {}) {
    const targetId = String(programId || '').trim();
    if (!targetId) {
      setNotice('Choose a pledge-library title before applying a manual match.', 'warn');
      return 0;
    }
    const targetRow = importLibraryRows().find((row) => String(derive.programId(row) || '') === targetId);
    if (!targetRow) {
      setNotice('That program could not be found in the current pledge library.', 'warn');
      return 0;
    }
    const safeRows = (Array.isArray(rows) ? rows : [])
      .filter((row) => row && !isImportMatched(row));
    if (!safeRows.length) return 0;
    const shouldPersist = options.persistRule !== false;
    const targetNola = derive.nola(targetRow) || '';
    safeRows.forEach((airing) => {
      const priorSourceCode = importedSourceCodeForRow(airing);
      const priorImportedNola = libraryNolaForImport(airing.imported_nola_code || airing.nola_code || '');
      airing.program_id = derive.programId(targetRow) || null;
      airing.pledge_program_id = airing.program_id;
      airing.matched_library_title = derive.title(targetRow) || '';
      airing.manual_match_program_id = airing.program_id;
      airing.manual_match_label = derive.title(targetRow) || '';
      airing.pending_manual_match_program_id = '';
      airing.pending_manual_match_label = '';
      airing.title = airing.matched_library_title || airing.imported_program_title || airing.title;
      airing.program_title = airing.title;
      airing.nola_code = targetNola || priorImportedNola || null;
      airing.imported_nola_code = priorImportedNola || null;
      airing.source_report_code = isReportOnlyProgramCode(priorSourceCode) ? priorSourceCode : (airing.source_report_code || null);
      airing.match_method = 'manual_library';
      airing.match_reason = 'Matched manually from import review';
      airing.pending_persist_match_rule = Boolean(shouldPersist);
      airing.row_hash = computeImportRowHash(airing);
    });
    if (shouldPersist) {
      const rememberedKeys = new Set();
      safeRows.forEach((airing) => {
        const importedTitle = airing?.imported_program_title || airing?.title || '';
        const importedNola = importedSourceCodeForRow(airing);
        const station = airing?.station || '';
        const key = aliasRuleKey(station, importedTitle, importedNola);
        if (!importedTitle || rememberedKeys.has(key)) return;
        rememberedKeys.add(key);
        storeAliasRule({ station, importedTitle, importedNola, targetProgram: targetRow });
      });
    }
    if (options.render !== false) renderAfterManualMatch({ deferFullRender: true });
    const label = utils.toDisplayText(safeRows[0]?.imported_program_title || safeRows[0]?.nola_code || 'row');
    const count = safeRows.length;
    const persistNote = shouldPersist ? ' Future imports will auto-match this title.' : '';
    if (options.status !== false) {
      setStatus(`Manual match applied for ${label}. ${utils.formatCount(count)} row${count === 1 ? '' : 's'} updated.${persistNote}`);
      setResultBanner(`Manual match applied. ${utils.formatCount(count)} row${count === 1 ? '' : 's'} updated in that title group.${persistNote} Existing duplicates will be skipped automatically.`);
    }
    return count;
  }

  function applyManualMatchToGroup(rowHash, programId, options = {}) {
    const rows = rowsForUnmatchedTitleGroup(rowHash).filter((row) => !isImportMatched(row));
    return applyManualMatchToRows(rows, programId, options);
  }

  function applyAllPendingMatches() {
    const pendingRows = getUnmatchedRows().filter((row) => String(row.pending_manual_match_program_id || '').trim());
    if (!pendingRows.length) {
      setNotice('Stage one or more unmatched-title matches before using Apply All.', 'warn');
      return;
    }
    const groups = new Map();
    pendingRows.forEach((row) => {
      const programId = String(row.pending_manual_match_program_id || '').trim();
      if (!programId) return;
      const groupKey = unmatchedTitleGroupKey(row) || row.row_hash || '';
      const key = `${programId}::${groupKey || row.row_hash || Math.random()}`;
      if (!groups.has(key)) {
        groups.set(key, { programId, persistRule: true, rows: [] });
      }
      const group = groups.get(key);
      group.persistRule = group.persistRule || row.pending_persist_match_rule === true;
      group.rows.push(row);
    });
    let updated = 0;
    let groupCount = 0;
    groups.forEach((group) => {
      const changed = applyManualMatchToRows(group.rows, group.programId, { persistRule: group.persistRule, render: false, status: false });
      if (changed) {
        updated += changed;
        groupCount += 1;
      }
    });
    if (updated) {
      renderAfterManualMatch({ deferFullRender: true });
      setNotice(`Applied staged matches to ${utils.formatCount(updated)} unmatched row${updated === 1 ? '' : 's'} across ${utils.formatCount(groupCount)} title group${groupCount === 1 ? '' : 's'}.`);
    }
  }

  function applyManualMatch(rowHash, programId) {
    return applyManualMatchToGroup(rowHash, programId);
  }



  function autoLinkImportRowToProgram(row, targetRow, matchMethod = 'manual_library', matchReason = '') {
    if (!row || !targetRow) return false;
    const targetId = derive.programId(targetRow) || null;
    if (!targetId) return false;
    row.program_id = targetId;
    row.pledge_program_id = targetId;
    row.matched_library_title = derive.title(targetRow) || '';
    row.manual_match_program_id = targetId;
    row.manual_match_label = derive.title(targetRow) || '';
    row.pending_manual_match_program_id = '';
    row.pending_manual_match_label = '';
    row.title = row.matched_library_title || row.imported_program_title || row.title;
    row.program_title = row.title;
    row.match_method = matchMethod || 'manual_library';
    row.match_reason = matchReason || 'Matched after refreshing pledge-library titles.';
    row.pending_persist_match_rule = row.pending_persist_match_rule === true;
    row.row_hash = computeImportRowHash(row);
    return true;
  }

  function refreshUnmatchedRowsAgainstCurrentLibrary() {
    if (!imp().airingsRows.length) return { autoMatched: 0, suggested: 0, stillUnmatched: 0 };
    const lookup = buildLibraryLookup();
    let autoMatched = 0;
    let suggested = 0;
    imp().airingsRows.forEach((row) => {
      if (!row || isImportMatched(row) || isNonSpecificRow(row) || row.match_method === 'ignored') return;
      const importedTitle = row.imported_program_title || row.program_title || row.title || '';
      const nola = row.nola_code || row.nola || row.program_nola || '';
      const match = findProgramForImport({ importedTitle, nola, station: row.station || '' }, lookup);
      if (match.program) {
        if (autoLinkImportRowToProgram(row, match.program, match.matchMethod, match.matchReason)) autoMatched += 1;
        return;
      }
      if (match.suggestedProgram) {
        row.pending_manual_match_program_id = String(derive.programId(match.suggestedProgram) || '').trim();
        row.pending_manual_match_label = derive.title(match.suggestedProgram) || '';
        row.match_method = 'suggested_title';
        row.match_reason = match.matchReason || 'Suggested after refreshing pledge-library titles.';
        row.fuzzy_score = match.fuzzyScore || row.fuzzy_score || null;
        suggested += 1;
        return;
      }
      if (match.matchReason) row.match_reason = match.matchReason;
    });
    imp().driveRows = deriveRollups(imp().airingsRows);
    imp().rawAccountingSummaries = buildAccountingSummaryRows();
    return { autoMatched, suggested, stillUnmatched: getUnmatchedRows().length };
  }

  async function refreshLibraryTitlesForImport(options = {}) {
    if (!state.client) {
      setNotice('Supabase is not connected, so pledge titles cannot be refreshed.', 'warn');
      return null;
    }
    try {
      const previousCount = state.rawRows?.length || 0;
      setStatus('Refreshing pledge-library titles from Supabase without clearing the current import batch…');
      if (els.importRefreshLibraryButton) els.importRefreshLibraryButton.disabled = true;
      await App.data.refreshRawRows();
      await refreshImportCanonicalRows();
      App.listUi?.buildFilterOptions?.();
      const nextCount = state.rawRows?.length || 0;
      const result = refreshUnmatchedRowsAgainstCurrentLibrary();
      await refreshExistingUnlinkedRows({ silent: true });
      await refreshSuspectRows({ silent: true });
      renderAll();
      const bits = [
        `Pledge titles refreshed: ${utils.formatCount(nextCount)} title${nextCount === 1 ? '' : 's'} loaded${previousCount && previousCount !== nextCount ? `, changed from ${utils.formatCount(previousCount)}` : ''}.`,
        result.autoMatched ? `${utils.formatCount(result.autoMatched)} current import row${result.autoMatched === 1 ? '' : 's'} auto-matched after the refresh.` : '',
        result.suggested ? `${utils.formatCount(result.suggested)} row${result.suggested === 1 ? '' : 's'} now has a suggested match staged.` : '',
        result.stillUnmatched ? `${utils.formatCount(result.stillUnmatched)} row${result.stillUnmatched === 1 ? '' : 's'} still need review.` : 'No unmatched rows remain in the current batch.'
      ].filter(Boolean);
      const message = bits.join(' ');
      setStatus(message);
      setResultBanner(message, result.stillUnmatched ? '' : 'success');
      if (!options.silent) setNotice(message, result.stillUnmatched ? '' : 'success');
      return result;
    } catch (error) {
      const message = `Could not refresh pledge-library titles. ${error?.message || error}`;
      setStatus(message, 'warn');
      setResultBanner(message, 'warn');
      setNotice(message, 'warn');
      return null;
    } finally {
      if (els.importRefreshLibraryButton) els.importRefreshLibraryButton.disabled = false;
    }
  }



  function selectedProgramRow(programId) {
    return importLibraryRows().find((row) => String(derive.programId(row) || '') === String(programId || '')) || null;
  }

  async function linkExistingUnlinkedRow(rowHash, programId) {
    const targetRow = selectedProgramRow(programId);
    const sourceRow = (imp().existingUnlinkedRows || []).find((row) => row.row_hash === rowHash) || null;
    if (!targetRow) {
      setNotice('Choose a pledge-library title before using Link selected title.', 'warn');
      return;
    }
    const payload = {
      program_id: derive.programId(targetRow) || null,
      pledge_program_id: derive.programId(targetRow) || null,
      matched_library_title: derive.title(targetRow) || '',
      match_method: 'manual_library',
      match_reason: 'Linked manually from quarantined imported rows review',
      approved_unlinked: false,
      review_status: null
    };
    const response = await App.data.updateImportedAiringByHash(rowHash, payload);
    if (response.error) throw response.error;
    if (sourceRow?.imported_program_title) {
      storeAliasRule({
        station: sourceRow?.raw?.station || '',
        importedTitle: sourceRow.imported_program_title,
        importedNola: historicalImportedNola(sourceRow.raw || sourceRow),
        targetProgram: targetRow
      });
    }
    await refreshExistingUnlinkedRows({ silent: true });
    await refreshTableStatus({ silent: true });
    setStatus('Quarantined imported row linked to the library.');
    setResultBanner('Quarantined imported row linked to the library.');
    setNotice('Quarantined imported row linked.');
  }

  async function approveExistingUnlinkedRow(rowHash) {
    if(!App.auth.canEdit()||!window.confirm('Retain this source result without a Program Library or pledge calendar attribution? The original revenue remains in the fundraiser.'))return;
    const response = await App.data.updateImportedAiringByHash(rowHash, {
      approved_unlinked: true,
      review_status: 'approved_unlinked',
      match_method: 'approved_unlinked',
      match_reason: 'Confirmed report-only during quarantine review; original source retained.',
      program_id:null,pledge_program_id:null,manual_match_program_id:null,matched_library_title:null,nola_code:null,is_manual_match:false
    });
    if (response.error) throw response.error;
    await refreshExistingUnlinkedRows({ silent: true });
    setStatus('Quarantined imported row kept unlinked.');
    setResultBanner('Quarantined imported row kept unlinked.');
    setNotice('Quarantined imported row kept unlinked.');
  }

  async function markExistingUnlinkedRowNonSpecific(rowHash) {
    const response = await App.data.updateImportedAiringByHash(rowHash, {
      program_id: null,
      pledge_program_id: null,
      matched_library_title: null,
      is_non_specific: true,
      approved_unlinked: true,
      review_status: 'non_specific',
      match_method: 'non_specific',
      match_reason: 'Marked as non-specific fundraiser revenue during quarantine review'
    });
    if (response.error) throw response.error;
    await refreshExistingUnlinkedRows({ silent: true });
    await refreshTableStatus({ silent: true });
    setStatus('Imported row marked as non-specific fundraiser revenue.');
    setResultBanner('Imported row marked as non-specific fundraiser revenue.');
    setNotice('Imported row marked as non-specific fundraiser revenue.');
  }

  async function deleteExistingUnlinkedRow(rowHash) {
    const response = await App.data.deleteImportedAiringByHash(rowHash);
    if (response.error) throw response.error;
    await refreshExistingUnlinkedRows({ silent: true });
    await refreshTableStatus({ silent: true });
    setStatus('Quarantined imported row deleted.');
    setResultBanner('Quarantined imported row deleted.');
    setNotice('Quarantined imported row deleted.');
  }


  async function linkSuspectRow(suspectId, programId) {
    const suspect = (imp().suspectRows || []).find((row) => row.id === suspectId);
    const targetRow = selectedProgramRow(programId);
    if (!suspect || !targetRow) {
      setNotice('Choose a pledge-library title before linking this suspect row.', 'warn');
      return;
    }
    const payload = {
      program_id: derive.programId(targetRow) || null,
      pledge_program_id: derive.programId(targetRow) || null,
      matched_library_title: derive.title(targetRow) || '',
      match_method: 'manual_library',
      match_reason: 'Linked manually from excluded suspect rows review',
      approved_unlinked: false,
      review_status: null,
      is_non_specific: false
    };
    await updateImportedRowsByHashes(suspect.row_hashes, payload);
    if (suspect.imported_program_title) {
      storeAliasRule({
        station: suspect?.raw?.station || '',
        importedTitle: suspect.imported_program_title,
        importedNola: historicalImportedNola(suspect.raw || suspect),
        targetProgram: targetRow
      });
    }
    if (imp().suspectLinkSelections) delete imp().suspectLinkSelections[suspectId];
    await App.performanceUi?.refreshData?.({ silent: true });
    App.performanceUi?.renderAll?.();
    await refreshExistingUnlinkedRows({ silent: true });
    await refreshTableStatus({ silent: true });
    await refreshSuspectRows({ silent: true });
    setStatus('Excluded suspect row linked to the library.');
    setResultBanner('Excluded suspect row linked to the library.');
    setNotice('Excluded suspect row linked.');
  }

  async function approveSuspectRow(suspectId) {
    const suspect = (imp().suspectRows || []).find((row) => row.id === suspectId);
    if (!suspect) return;
    const selectedProgramId = imp().suspectLinkSelections?.[suspectId] || suspect.pending_link_program_id || '';
    if (selectedProgramId) {
      await linkSuspectRow(suspectId, selectedProgramId);
      return;
    }
    await updateImportedRowsByHashes(suspect.row_hashes, {
      approved_unlinked: true,
      review_status: 'approved_unlinked',
      match_method: 'approved_unlinked',
      match_reason: 'Approved from excluded suspect rows review'
    });
    if (imp().suspectLinkSelections) delete imp().suspectLinkSelections[suspectId];
    await App.performanceUi?.refreshData?.({ silent: true });
    App.performanceUi?.renderAll?.();
    await refreshExistingUnlinkedRows({ silent: true });
    await refreshSuspectRows({ silent: true });
    setStatus('Excluded suspect row approved for analytics.');
    setResultBanner('Excluded suspect row approved for analytics.');
    setNotice('Excluded suspect row approved.');
  }

  async function deleteSuspectRow(suspectId) {
    const suspect = (imp().suspectRows || []).find((row) => row.id === suspectId);
    if (!suspect) return;
    await deleteImportedRowsByHashes(suspect.row_hashes);
    await refreshExistingUnlinkedRows({ silent: true });
    await refreshTableStatus({ silent: true });
    await refreshSuspectRows({ silent: true });
    setStatus('Excluded suspect row deleted.');
    setResultBanner('Excluded suspect row deleted.');
    setNotice('Excluded suspect row deleted.');
  }

  async function createAndLinkNewProgram(rowHash) {
    if (!App.auth.canEdit()) {
      setNotice('Sign in as admin to create a new pledge title from an unmatched row.', 'warn');
      return;
    }
    const airing = imp().airingsRows.find((row) => row.row_hash === rowHash);
    if (!airing) return;
    const title = utils.normalizeText(airing.imported_program_title || airing.title);
    const rawImportedCode = importedSourceCodeForRow(airing);
    const nola = libraryNolaForImport(airing.imported_nola_code || airing.nola_code || '');
    if (!title) {
      setNotice('This unmatched row has no usable title, so a new library title cannot be created from it.', 'warn');
      return;
    }
    if (!nola) {
      const extra = rawImportedCode && isReportOnlyProgramCode(rawImportedCode) ? ` It has report program ID ${rawImportedCode}, but no pledge-library NOLA was imported.` : '';
      setNotice(`This unmatched row has no usable pledge-library NOLA, so it cannot create a new pledge title yet.${extra}`, 'warn');
      return;
    }
    const existing = importLibraryRows().find((row) => utils.normalizeLookupKey(derive.nola(row)) === utils.normalizeLookupKey(nola));
    if (existing) {
      setNotice('This NOLA belongs to '+derive.title(existing)+'. Select the correct existing title explicitly, or keep this airing as report-only; no automatic link was made.','warn');
      return;
    }
    try {
      setStatus(`Creating a new pledge-library title for ${utils.toDisplayText(title)}…`);
      const response = await App.data.createProgram({ title, nola_code: nola });
      if (response.error) throw response.error;
      await App.data.refreshRawRows();
      await refreshImportCanonicalRows();
      App.listUi?.buildFilterOptions?.();
      const createdId = derive.programId(response.data || {});
      syncPendingManualMatch(rowHash, createdId);
      const linkedCount = applyManualMatchToGroup(rowHash, createdId);
      setNotice(`Created ${title} and linked ${utils.formatCount(linkedCount)} row${linkedCount === 1 ? '' : 's'} from that unmatched title group.`);
    } catch (error) {
      setNotice(`Could not create a new pledge title from that unmatched row. ${error?.message || error}`, 'warn');
    }
  }

  function renderUnmatchedRows() {
    if (els.importUnmatchedPill) els.importUnmatchedPill.textContent = `${utils.formatCount(getUnmatchedRows().length)} rows`;
    const bodyEl = els.importUnmatchedBody;
    if (!bodyEl) return;
    const rows = getUnmatchedRows();
    if (!rows.length) {
      bodyEl.innerHTML = '<tr><td colspan="9" class="placeholder-row">No rows need match approval right now.</td></tr>';
      return;
    }
    bodyEl.innerHTML = rows.slice(0, 80).map((row) => {
      const options = buildLibraryProgramOptions(row.imported_program_title || row.title || row.nola_code || '');
      const selectedProgramId = String(row.pending_manual_match_program_id || row.manual_match_program_id || '');
      const optionHtml = ['<option value="">Select a pledge title…</option>']
        .concat(options.map((entry) => `<option value="${escape(entry.value)}" ${selectedProgramId === String(entry.value) ? 'selected' : ''}>${escape(entry.label)}</option>`))
        .join('');
      const importedTitle = row.imported_program_title || row.title || 'Imported row';
      const reason = getMatchReason(row);
      const suggestedTitle = row.pending_manual_match_program_id || row.manual_match_program_id
        ? (options.find((entry) => String(entry.value) === selectedProgramId)?.label || '')
        : '';
      const libraryNola = libraryNolaForProgramId(selectedProgramId);
      const sourceChip = importedSourceCodeLabel(row);
      const libraryNolaChip = libraryNola ? `<span class="mini-chip">Library NOLA ${escape(libraryNola)}</span>` : '';
      return `
      <tr class="import-match-review-row">
        <td colspan="9">
          <div class="import-match-card">
            <div class="import-match-card-main">
              <strong>${escape(importedTitle)}</strong>
              <span class="mini-chip">${escape(sourceChip)}</span>
              ${libraryNolaChip}
              <span class="mini-chip">${escape(formatImportedAiredAt(row))}</span>
              <span class="mini-chip">${row.dollars == null ? 'No dollars' : escape(utils.formatMoney(row.dollars))}</span>
            </div>
            <div class="import-match-card-reason">${escape(reason)}${suggestedTitle ? ` · Suggested: ${escape(suggestedTitle)}` : ''}</div>
            <div class="import-match-card-controls">
              <select class="import-manual-match-select" data-row-hash="${escape(row.row_hash)}">${optionHtml}</select>
              <div class="muted import-rule-auto-note">Confirmed matches are remembered automatically for future reports.</div>
              <div class="import-match-actions">
                <button type="button" class="ghost import-apply-match-button" data-row-hash="${escape(row.row_hash)}">Apply</button>
                <button type="button" class="ghost import-create-link-button" data-row-hash="${escape(row.row_hash)}">Create + link</button>
                <button type="button" class="ghost import-report-only-button" data-row-hash="${escape(row.row_hash)}">Keep as report-only</button>
              </div>
            </div>
          </div>
        </td>
      </tr>`;
    }).join('');
  }


  function filteredExistingUnlinkedRows() {
    const rows = imp().existingUnlinkedRows || [];
    const needle = utils.normalizeLookupKey(imp().quarantineFilterText || '');
    if (!needle) return rows;
    return rows.filter((row) => utils.normalizeLookupKey([
      row.imported_program_title,
      row.nola_code,
      row.air_date,
      row.air_time,
      row.source_file_name,
      row.match_reason,
      row.approved_unlinked ? 'approved' : ''
    ].join(' ')).includes(needle));
  }

  function renderQuarantinePreview() {
    if (!els.importQuarantinePreview) return;
    const rows = imp().existingUnlinkedRows || [];
    const selected = rows.find((row) => row.row_hash === imp().selectedExistingUnlinkedHash) || filteredExistingUnlinkedRows()[0] || null;
    if (!selected) {
      els.importQuarantinePreview.innerHTML = 'Choose a quarantined row to inspect the imported fields and review why it is still unlinked.';
      return;
    }
    imp().selectedExistingUnlinkedHash = selected.row_hash;
    const raw = selected.raw || {};
    const entries = Object.keys(raw)
      .filter((key) => raw[key] != null && raw[key] !== '' && !/^__/.test(key))
      .sort(utils.compareText)
      .slice(0, 24)
      .map((key) => `<div class="import-quarantine-preview-row"><dt>${escape(key.replace(/_/g, ' '))}</dt><dd>${escape(typeof raw[key] === 'object' ? JSON.stringify(raw[key]) : String(raw[key]))}</dd></div>`)
      .join('');
    els.importQuarantinePreview.innerHTML = `
      <div class="import-quarantine-preview-head">
        <strong>${escape(selected.imported_program_title || 'Untitled imported row')}</strong>
        <span class="mini-chip">${escape(selected.nola_code || 'No NOLA')}</span>
        <span class="mini-chip">${escape(selected.air_date || 'No date')}</span>
        <span class="mini-chip">${escape(selected.source_file_name || 'No file')}</span>
      </div>
      <div class="muted">${escape(selected.match_reason || 'No reason recorded')}${selected.is_non_specific ? ' · non-specific fundraiser revenue' : ''}${selected.approved_unlinked && !selected.is_non_specific ? ' · approved to remain unlinked' : ''}</div>
      <dl class="import-quarantine-preview-grid">${entries || '<div class="placeholder-row">No additional imported fields were available for preview.</div>'}</dl>`;
  }

  function renderExistingUnlinkedRows() {
    const allRows = imp().existingUnlinkedRows || [];
    if (els.importExistingUnlinkedPill) els.importExistingUnlinkedPill.textContent = `${utils.formatCount(allRows.length)} rows`;
    const bodyEl = els.importExistingUnlinkedBody;
    if (!bodyEl) return;
    if (imp().existingUnlinkedError) {
      bodyEl.innerHTML = `<tr><td colspan="8" class="placeholder-row">${escape(imp().existingUnlinkedError)}</td></tr>`;
      renderQuarantinePreview();
      return;
    }
    const rows = filteredExistingUnlinkedRows();
    if (!rows.length) {
      bodyEl.innerHTML = '<tr><td colspan="8" class="placeholder-row">No quarantined imported rows match this filter right now.</td></tr>';
      renderQuarantinePreview();
      return;
    }
    if (!rows.some((row) => row.row_hash === imp().selectedExistingUnlinkedHash)) imp().selectedExistingUnlinkedHash = rows[0]?.row_hash || '';
    bodyEl.innerHTML = rows.slice(0, 80).map((row) => {
      const options = buildLibraryProgramOptions(row.imported_program_title || row.nola_code || '');
      const optionHtml = ['<option value="">Select a pledge title…</option>']
        .concat(options.map((entry) => `<option value="${escape(entry.value)}" ${String(row.pending_link_program_id || '') === String(entry.value) ? 'selected' : ''}>${escape(entry.label)}</option>`))
        .join('');
      const selectedClass = row.row_hash === imp().selectedExistingUnlinkedHash ? ' import-quarantine-row-selected' : '';
      const statusBits = [row.match_reason || 'No library link', row.source_file_name || '—'];
      if (row.is_non_specific) statusBits.push('candidate non-specific');
      else if (row.approved_unlinked) statusBits.push('approved');
      return `
      <tr class="import-quarantine-row${selectedClass}" data-row-hash="${escape(row.row_hash)}">
        <td>${escape(row.imported_program_title || '—')}</td>
        <td>${escape(row.nola_code || '—')}</td>
        <td>${escape(row.air_date || '—')}</td>
        <td>${escape(row.air_time || '—')}</td>
        <td>${row.dollars == null ? '—' : escape(utils.formatMoney(row.dollars))}</td>
        <td>${escape(statusBits.join(' · '))}</td>
        <td><select class="import-existing-link-select" data-row-hash="${escape(row.row_hash)}">${optionHtml}</select></td>
        <td>
          <div class="import-match-actions">
            <button type="button" class="ghost import-existing-apply-button" data-row-hash="${escape(row.row_hash)}">Link selected title</button>
            ${row.is_non_specific ? `<button type="button" class="ghost import-existing-nonspecific-button" data-row-hash="${escape(row.row_hash)}">Mark non-specific</button>` : `<button type="button" class="ghost import-existing-approve-button" data-row-hash="${escape(row.row_hash)}">Keep unlinked</button>`}
            <button type="button" class="ghost import-existing-delete-button" data-row-hash="${escape(row.row_hash)}">Delete</button>
          </div>
        </td>
      </tr>`;
    }).join('');
    renderQuarantinePreview();
  }

  function renderPreviews() {
    if (els.importAiringsPill) els.importAiringsPill.textContent = `${utils.formatCount(imp().airingsRows.length)} rows`;
    if (els.importDrivePill) els.importDrivePill.textContent = `${utils.formatCount(imp().driveRows.length)} derived rows`;

    renderPreviewRows(imp().airingsRows, els.importAiringsBody, [
      { key: 'imported_program_title', format: (_value, row) => row.imported_program_title || row.title || '—' },
      { key: 'matched_library_title', html: (value, row) => {
        const label = value || '—';
        const canUnlink = App.auth.canEdit() && !row.is_non_specific && isImportMatched(row);
        if (!canUnlink) return escape(label);
        return `<div class="import-match-actions"><span>${escape(label)}</span><button type="button" class="ghost import-unlink-match-button" data-row-hash="${escape(row.row_hash || '')}">Unlink match</button></div>`;
      } },
      { key: 'nola_code' },
      { key: 'aired_at', format: (_value, row) => formatImportedAiredAt(row) },
      { key: 'dollars', format: (value) => value == null ? '—' : utils.formatMoney(value) },
      { key: 'pledge_count' },
      { key: 'program_minutes' },
      { key: 'match_method', format: (value, row) => {
        if (value === 'manual_library') return 'manual match';
        if (value === 'manual_unlinked') return 'unlinked / needs review';
        if (value === 'saved_title_rule') return 'saved rule';
        if (value === 'title_exact') return 'exact title';
        if (value === 'title_fuzzy') return 'fuzzy title';
        if (value === 'non_specific') return 'non-specific';
        if (value === 'unmatched_nola') return 'needs review';
        return value || row.match_reason || '—';
      } }
    ], 'No parsed airings rows yet.', {
      rowClass: (row) => {
        const hasLibraryMatch = Boolean(row.matched_library_title || row.program_id || row.pledge_program_id || row.manual_match_program_id);
        return !row.is_non_specific && !hasLibraryMatch ? 'import-preview-row-needs-match' : '';
      }
    });

    renderPreviewRows(imp().driveRows, els.importDriveBody, [
      { key: 'title' },
      { key: 'nola_code' },
      { key: 'fundraiser_label' },
      { key: 'total_dollars', format: (value) => value == null ? '—' : utils.formatMoney(value) },
      { key: 'total_pledges' },
      { key: 'airing_count' }
    ], 'No derived fundraiser rollups yet.');

    renderUnmatchedRows();
    renderExistingUnlinkedRows();
  }

  function getPendingManualMatchRows() {
    return getUnmatchedRows().filter((row) => String(row.pending_manual_match_program_id || '').trim());
  }

  function renderActions() {
    const canEdit = App.auth.canEdit();
    const allRowCount = Array.isArray(imp().airingsRows) ? imp().airingsRows.length : 0;
    const matchedCount = getMatchedRows().length;
    const importableCount = getImportableRows().length;
    const pendingMatchCount = getPendingManualMatchRows().length;
    const unreconciledFiles = filesWithReconciliationDifferences();
    const hasDiffs = unreconciledFiles.length > 0;
    // Keep the write button clickable once a report has rows. The actual write path still
    // blocks non-admin sessions, unreconciled files, and zero importable rows with a clear
    // message. Disabling the button hid those messages and made the import flow look dead.
    const canTryImport = Boolean(allRowCount);
    const canBuild = Boolean(canEdit && matchedCount);
    const importTitle = !allRowCount
      ? 'Load imported airings first.'
      : (!canEdit
        ? 'Admin sign-in is required. Click for the sign-in/admin warning.'
        : (hasDiffs
          ? `Fix the raw CSV reconciliation difference for ${utils.formatCount(unreconciledFiles.length)} file${unreconciledFiles.length === 1 ? '' : 's'} first.`
          : (importableCount
            ? `${utils.formatCount(importableCount)} matched/non-specific/report-only row${importableCount === 1 ? '' : 's'} ready to import. ${pendingMatchCount ? `${utils.formatCount(pendingMatchCount)} staged match${pendingMatchCount === 1 ? '' : 'es'} still need Apply/Apply All before import.` : ''}`
            : (pendingMatchCount
              ? `${utils.formatCount(pendingMatchCount)} staged match${pendingMatchCount === 1 ? '' : 'es'} found. Click Apply or Apply All before importing.`
              : 'No matched/importable rows yet. Link rows or mark rows non-specific first.'))));
    const importIsWorking = Boolean(imp().importInProgress);
    document.querySelectorAll('#import-supabase-button, .import-supabase-trigger').forEach((button) => {
      if (!button.dataset.defaultLabel) button.dataset.defaultLabel = button.textContent || 'Import / reimport matched rows to Supabase';
      button.disabled = importIsWorking || !canTryImport;
      button.title = importIsWorking ? 'Import/reimport is running. Please wait.' : importTitle;
      button.classList.toggle('is-working', importIsWorking);
      if (importIsWorking) {
        button.setAttribute('aria-busy', 'true');
        button.textContent = 'Importing…';
      } else {
        button.removeAttribute('aria-busy');
        button.textContent = button.dataset.defaultLabel;
      }
    });
    if (els.importBuildScheduleButton) {
      els.importBuildScheduleButton.textContent = 'Reconstruct archive schedule';
      els.importBuildScheduleButton.disabled = !canBuild;
      els.importBuildScheduleButton.title = !canEdit
        ? 'Admin sign-in required for archive schedule reconstruction.'
        : (hasDiffs
          ? `Fix the raw CSV reconciliation difference for ${utils.formatCount(unreconciledFiles.length)} file${unreconciledFiles.length === 1 ? '' : 's'} first.`
          : (matchedCount ? 'Optional archive reconstruction only. Ordinary Results Import never changes schedules.' : 'Load matched imported airings first, then sign in as admin.'));
    }
    document.querySelectorAll('.import-apply-all-trigger').forEach((button) => {
      button.disabled = !pendingMatchCount;
      button.title = pendingMatchCount ? `Apply ${utils.formatCount(pendingMatchCount)} staged manual match${pendingMatchCount === 1 ? '' : 'es'}.` : 'Choose one or more pledge-library titles before using Apply All.';
    });
    if (hasDiffs) {
      setStatusPill(`Reconcile raw CSV totals · ${utils.formatCount(unreconciledFiles.length)} file${unreconciledFiles.length === 1 ? '' : 's'}`, true);
      return;
    }
    setStatusPill(canEdit ? (importableCount ? `${utils.formatCount(importableCount)} row${importableCount === 1 ? '' : 's'} ready to import` : 'Raw totals reconciled') : 'Preview / export mode', !canEdit);
  }

  // Read-only reconciliation of actual imported events against saved calendar airings.
  // Keep this independent of the import transaction and analytics exclusion queue.
  let scheduleReconciliation = {schedules:[],rows:[],selectedId:'',loading:false,error:'',loaded:false};
  function reconciliationDate(row) {
    return String(row.air_date||'').slice(0,10)||utils.dateKeyFromDate(row.aired_at)||'';
  }
  function reconciliationMinute(row) {
    const match=String(row.air_time||'').match(/^(\d{1,2}):(\d{2})/);
    if(match) return Number(match[1])*60+Number(match[2]);
    return null;
  }
  function reconciliationClock(minutes) {
    if (minutes==null||!Number.isFinite(Number(minutes))) return '—';
    const m=Number(minutes);
    return String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');
  }
  function reconciliationProgramId(row) {
    return String(row.manual_match_program_id||row.program_id||row.pledge_program_id||'').trim();
  }
  function buildScheduleReconciliation(schedule,rows) {
    const within=row=>reconciliationDate(row)>=schedule.startDate&&reconciliationDate(row)<=schedule.endDate;
    const inside=rows.filter(within);
    const batches=new Set(inside.map(row=>row.import_batch_id).filter(Boolean));
    const outside=rows.filter(row=>!within(row)&&row.import_batch_id&&batches.has(row.import_batch_id));
    const specific=inside.filter(row=>!isNonSpecificRow(row));
    const used=new Set(), entries=[];
    const push=(kind,title,date,minutes,dollars,note,reportTitle='')=>entries.push({kind,title,date,minutes,dollars,note,reportTitle});
    for(const p of schedule.placements||[]) {
      if(!p||!p.dateKey) continue;
      const candidates=specific.filter(row=>reconciliationDate(row)===p.dateKey&&reconciliationMinute(row)===Number(p.startMinutes));
      const byHash=candidates.filter(row=>p.sourceAiringHash&&row.row_hash===p.sourceAiringHash);
      const matches=byHash.length?byHash:candidates;
      const title=p.programTitle||p.placeholderTitle||'Untitled';
      const regular=p.isNonPledge||p.placementType==='regular';
      if(regular) {
        matches.forEach(row=>used.add(row));
        push('Regular programming',title,p.dateKey,p.startMinutes,matches.length===1?Number(matches[0].dollars||0):null,matches.length?'Report row exists; calendar is not a pledge block.':'Not scheduled for pledge.');
        continue;
      }
      if(matches.length>1) {
        matches.forEach(row=>used.add(row));
        push('Ambiguous match',title,p.dateKey,p.startMinutes,null,'Multiple report rows at this slot; review before linking.');
        continue;
      }
      if(!matches.length) {
        const manual=p.manualResultRecorded===true||p.manualResultRecorded==='true';
        const inferred=p.resultEvidenceStatus==='missing_report_row'||(p.importedFromReport&&!p.sourceAiringHash&&!p.sourceImportBatchId&&!p.sourceName&&Number(p.importedBroadcastDollars||0)===0);
        push(manual?'Manual result':inferred?'Unverified zero':'Missing report row',title,p.dateKey,p.startMinutes,manual?Number(p.manualBroadcastDollars||0):null,manual?'Manual entry retained.':inferred?'No supporting report row. A previously inferred $0 is not a confirmed result.':'Scheduled airing has no matching report entry.');
        continue;
      }
      const row=matches[0];used.add(row);
      const rid=reconciliationProgramId(row),pid=String(p.programId||'').trim(),dollars=Number(row.dollars??row.contribution_amount??0);
      const reportTitle=row.imported_program_title||row.program_title||row.title||'';
      if(!rid||!pid||rid!==pid) {
        push('Library match needs review',title,p.dateKey,p.startMinutes,dollars,'Report links to '+(row.matched_library_title||row.program_title||'no library title')+'.',reportTitle);
      } else if(!p.sourceAiringHash||p.sourceAiringHash!==row.row_hash||!p.importedFromReport) {
        push('Attachment needs review',title,p.dateKey,p.startMinutes,dollars,'Matching report row exists; saved calendar attachment is missing or stale.',reportTitle);
      } else if(Math.abs(Number(p.importedBroadcastDollars||0)-dollars)>0.005) {
        push('Amount differs',title,p.dateKey,p.startMinutes,dollars,'Calendar shows '+utils.formatMoney(Number(p.importedBroadcastDollars||0))+'.',reportTitle);
      } else {
        push('Reconciled',title,p.dateKey,p.startMinutes,dollars,row.title_mismatch_flag?'Report wording differs; library identity, date/time and amount agree.':'Library identity, date/time and amount agree.',reportTitle);
      }
    }
    for(const row of specific) if(!used.has(row)) {
      push(reconciliationProgramId(row)?'Report only':'Unlinked report row',row.imported_program_title||row.program_title||row.title||'Untitled',reconciliationDate(row),reconciliationMinute(row),Number(row.dollars||0),reconciliationProgramId(row)?'Imported result has no matching scheduled airing.':row.match_reason||'No library match.');
    }
    for(const row of outside) push('Outside fundraiser dates',row.imported_program_title||row.program_title||row.title||'Untitled',reconciliationDate(row),reconciliationMinute(row),Number(row.dollars||0),'Same import batch, outside saved fundraiser dates. Attribution requires review.');
    const sum=list=>list.reduce((n,row)=>n+Number(row.dollars??row.contribution_amount??0),0);
    return {entries,inside:sum(inside),specific:sum(specific),nonSpecific:sum(inside.filter(isNonSpecificRow)),outside:sum(outside),reportCount:inside.length,outsideCount:outside.length};
  }

  function renderScheduleReconciliation() {
    const host=document.getElementById('import-schedule-reconciliation');
    if(!host) return;
    const select=host.querySelector('[data-reconciliation-schedule]');
    const summary=host.querySelector('[data-reconciliation-summary]');
    const body=host.querySelector('[data-reconciliation-rows]');
    const issuesOnly=host.querySelector('[data-reconciliation-issues]').checked;
    if(scheduleReconciliation.loading){summary.textContent='Loading saved schedules and imported report rows…';return;}
    if(scheduleReconciliation.error){summary.textContent=scheduleReconciliation.error;return;}
    if(!scheduleReconciliation.loaded) return;
    const schedules=scheduleReconciliation.schedules;
    select.innerHTML=schedules.map(s=>'<option value="'+escape(s.id)+'">'+escape(s.title+' · '+s.startDate+' – '+s.endDate)+'</option>').join('');
    select.value=scheduleReconciliation.selectedId;
    const schedule=schedules.find(s=>s.id===select.value);
    if(!schedule){summary.textContent='No saved fundraiser schedules available.';body.innerHTML='';return;}
    const result=buildScheduleReconciliation(schedule,scheduleReconciliation.rows);
    const excluded=new Set(['Reconciled','Regular programming','Manual result']);
    const issueCount=result.entries.filter(row=>!excluded.has(row.kind)).length;
    summary.textContent=issueCount+' review items · '+result.reportCount+' in-range report rows · '+utils.formatMoney(result.inside)+' in range ('+utils.formatMoney(result.specific)+' program-specific; '+utils.formatMoney(result.nonSpecific)+' non-specific) · '+result.outsideCount+' same-batch rows outside range: '+utils.formatMoney(result.outside);
    const entries=result.entries.filter(row=>!issuesOnly||!excluded.has(row.kind)).sort((a,b)=>a.date.localeCompare(b.date)||Number(a.minutes||0)-Number(b.minutes||0)||a.title.localeCompare(b.title));
    body.innerHTML=entries.length?entries.map(row=>'<tr><td>'+escape(row.title)+'</td><td>'+escape(row.date)+' '+escape(reconciliationClock(row.minutes))+'</td><td>'+escape(row.kind)+'</td><td>'+escape(row.dollars===null?'—':utils.formatMoney(row.dollars))+'</td><td>'+escape(row.note)+(row.reportTitle&&row.reportTitle!==row.title?'<div class="muted">Report: '+escape(row.reportTitle)+'</div>':'')+'</td></tr>').join(''):'<tr><td colspan="5" class="placeholder-row">No matching review items.</td></tr>';
  }
  async function loadScheduleReconciliation() {
    if(scheduleReconciliation.loading||!state.client)return;
    scheduleReconciliation.loading=true;scheduleReconciliation.error='';renderScheduleReconciliation();
    try {
      const [schedules,rows]=await Promise.all([App.data.fetchSchedulesRemote(),App.data.fetchImportedAirings()]);
      scheduleReconciliation.schedules=schedules.filter(s=>s.startDate&&s.endDate).sort((a,b)=>b.endDate.localeCompare(a.endDate));
      scheduleReconciliation.rows=rows||[];
      if(!scheduleReconciliation.schedules.some(s=>s.id===scheduleReconciliation.selectedId)) {
        const today=utils.dateKeyFromDate(new Date());
        scheduleReconciliation.selectedId=(scheduleReconciliation.schedules.find(s=>s.endDate<=today&&(rows||[]).some(row=>reconciliationDate(row)>=s.startDate&&reconciliationDate(row)<=s.endDate))||scheduleReconciliation.schedules[0])?.id||'';
      }
      scheduleReconciliation.loaded=true;
    }catch(error){scheduleReconciliation.error='Could not load reconciliation: '+(error.message||String(error));}
    finally{scheduleReconciliation.loading=false;renderScheduleReconciliation();}
  }
  function ensureScheduleReconciliationPanel() {
    if(document.getElementById('import-schedule-reconciliation')) return;
    const anchor=els.importSuspectBody?.closest('details');
    if(!anchor) return;
    const host=document.createElement('details');
    host.id='import-schedule-reconciliation';
    host.className='performance-card performance-disclosure import-disclosure-card';
    host.innerHTML='<summary>Fundraiser reconciliation</summary><div class="performance-disclosure-body import-disclosure-body"><div class="toolbar-actions wrap"><select data-reconciliation-schedule aria-label="Fundraiser"></select><button type="button" class="ghost" data-reconciliation-refresh>Refresh</button><label><input type="checkbox" data-reconciliation-issues checked> Issues only</label></div><p class="muted" data-reconciliation-summary>Open to compare saved schedule and imported report evidence.</p><div class="table-wrap import-preview-wrap"><table class="programs-table import-preview-table"><thead><tr><th>Program</th><th>Air date / time</th><th>Status</th><th>Report dollars</th><th>Evidence</th></tr></thead><tbody data-reconciliation-rows></tbody></table></div></div>';
    anchor.before(host);
    host.addEventListener('toggle',()=>{if(host.open&&!scheduleReconciliation.loaded)void loadScheduleReconciliation();});
    host.querySelector('[data-reconciliation-refresh]').addEventListener('click',()=>void loadScheduleReconciliation());
    host.querySelector('[data-reconciliation-schedule]').addEventListener('change',event=>{scheduleReconciliation.selectedId=event.target.value;renderScheduleReconciliation();});
    host.querySelector('[data-reconciliation-issues]').addEventListener('change',renderScheduleReconciliation);
  }

  function renderAll() {
    ensureScheduleReconciliationPanel();
    if (els.importTargetSelect) els.importTargetSelect.value = imp().targetMode || 'auto';
    renderSummary();
    renderTableStatus();
    renderWarnings();
    renderFileAudit();
    renderAccountingLedger();
    renderPreviews();
    renderSuspectRows();
    renderActions();
  }

  async function ensureReady() {
    if (!state.client) {
      renderAll();
      return false;
    }
    if (!imp().ready) {
      try { await refreshImportCanonicalRows(); }
      catch(error) { setNotice('Could not load canonical Program Library: '+(error.message||error),'warn'); }
      await loadRememberedAliasRules();
      imp().reportTotalsByFile = utils.storageGet(IMPORT_REPORT_TOTALS_STORAGE_KEY, {});
      await refreshTableStatus({ silent: true });
      await refreshExistingUnlinkedRows({ silent: true });
      await refreshSuspectRows({ silent: true });
      imp().ready = true;
    }
    renderAll();
    return true;
  }

  function normalizeDroppedFiles(fileList) {
    return [...(fileList || [])].filter(Boolean);
  }

  async function handleImportedFiles(files = []) {
    const usable = normalizeDroppedFiles(files);
    if (!usable.length) return;
    await analyzeFiles(usable);
  }

  function bindEvents() {
    els.importTargetSelect?.addEventListener('change', async (event) => {
      imp().targetMode = event.target.value || 'auto';
      if (imp().rawFiles.length) await analyzeFiles(imp().rawFiles);
      else renderAll();
    });
    els.importFileInput?.addEventListener('change', async (event) => {
      const files = normalizeDroppedFiles(event.target.files);
      if (!files.length) return;
      await handleImportedFiles(files);
    });
    els.importDropZone?.addEventListener('dragenter', (event) => {
      event.preventDefault();
      els.importDropZone.classList.add('drag-over');
    });
    els.importDropZone?.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      els.importDropZone.classList.add('drag-over');
    });
    els.importDropZone?.addEventListener('dragleave', (event) => {
      event.preventDefault();
      const nextTarget = event.relatedTarget;
      if (nextTarget && els.importDropZone.contains(nextTarget)) return;
      els.importDropZone.classList.remove('drag-over');
    });
    els.importDropZone?.addEventListener('drop', (event) => {
      event.preventDefault();
      els.importDropZone.classList.remove('drag-over');
      void handleImportedFiles(event.dataTransfer?.files || []);
    });
    els.importClearButton?.addEventListener('click', clearBatch);
    els.importRefreshButton?.addEventListener('click', async () => {
      await refreshTableStatus();
      await refreshExistingUnlinkedRows({ silent: true });
      await refreshSuspectRows({ silent: true });
      setStatus('Table probe refreshed.');
    });
    els.importRefreshQuarantineButton?.addEventListener('click', async () => {
      await refreshExistingUnlinkedRows();
      setStatus('Quarantined imported rows refreshed.');
    });
    els.importRefreshSuspectButton?.addEventListener('click', async () => {
      await refreshSuspectRows();
      setStatus('Excluded suspect rows refreshed.');
    });
    els.importQuarantineFilter?.addEventListener('input', (event) => {
      imp().quarantineFilterText = event.target.value || '';
      renderExistingUnlinkedRows();
    });
    els.importSuspectFilter?.addEventListener('input', (event) => {
      imp().suspectFilterText = event.target.value || '';
      renderSuspectRows();
    });
    els.importExportAiringsButton?.addEventListener('click', () => {
      const matchedRows = getMatchedRows();
      if (!matchedRows.length) {
        setNotice('There are no matched airings rows to export yet.', 'warn');
        return;
      }
      downloadCsv(`pledge-airings-matched-${Date.now()}.csv`, matchedRows);
    });
    els.importExportDriveButton?.addEventListener('click', () => {
      downloadCsv(`pledge-fundraiser-rollups-derived-${Date.now()}.csv`, imp().driveRows);
    });
    els.importSupabaseButton?.addEventListener('click', () => { void importToSupabase(); });
    els.importBuildScheduleButton?.addEventListener('click', () => { void buildSchedulerFromCurrentBatch(); });
    els.importRefreshLibraryButton?.addEventListener('click', () => { void refreshLibraryTitlesForImport(); });
    els.importApplyAllButton?.addEventListener('click', () => { applyAllPendingMatches(); });
    document.querySelectorAll('.import-supabase-trigger').forEach((button) => button.addEventListener('click', () => { void importToSupabase(); }));
    document.querySelectorAll('.import-apply-all-trigger').forEach((button) => button.addEventListener('click', () => { applyAllPendingMatches(); }));
    const syncReportTotalInput = (event) => {
      const input = event.target.closest('.import-report-total-input');
      if (!input) return;
      const fileKey = input.getAttribute('data-file-key') || '';
      setManualReportTotalForFile(fileKey, input.value || '');
    };
    els.importFileBody?.addEventListener('input', syncReportTotalInput);
    els.importFileBody?.addEventListener('change', syncReportTotalInput);
    els.importFileBody?.addEventListener('focusout', syncReportTotalInput);
    els.importFileBody?.addEventListener('keydown', (event) => {
      const input = event.target.closest('.import-report-total-input');
      if (!input || event.key !== 'Enter') return;
      event.preventDefault();
      const fileKey = input.getAttribute('data-file-key') || '';
      setManualReportTotalForFile(fileKey, input.value || '');
      input.blur();
    });
    els.importAiringsBody?.addEventListener('click', (event) => {
      const unlinkButton = event.target.closest('.import-unlink-match-button');
      if (!unlinkButton) return;
      const rowHash = unlinkButton.getAttribute('data-row-hash') || '';
      unlinkCurrentImportMatch(rowHash);
    });
    els.importUnmatchedBody?.addEventListener('change', (event) => {
      const select = event.target.closest('.import-manual-match-select');
      if (!select) return;
      const rowHash = select.getAttribute('data-row-hash') || '';
      syncPendingManualMatch(rowHash, select.value || '');
      syncVisibleManualMatchControls(rowHash, select.value || '');
      renderActions();
    });
    els.importUnmatchedBody?.addEventListener('click', (event) => {
      const applyButton = event.target.closest('.import-apply-match-button');
      if (applyButton) {
        const rowHash = applyButton.getAttribute('data-row-hash') || '';
        const select = els.importUnmatchedBody.querySelector(`.import-manual-match-select[data-row-hash="${cssEscape(rowHash)}"]`);
        const selectedProgramId = select?.value || '';
        syncPendingManualMatch(rowHash, selectedProgramId);
        applyManualMatch(rowHash, selectedProgramId);
        return;
      }
      const reportOnlyButton=event.target.closest('.import-report-only-button');
      if(reportOnlyButton) {
        if(!App.auth.canEdit())return;
        const row=imp().airingsRows.find(r=>r.row_hash===reportOnlyButton.dataset.rowHash);
        if(!row||isNonSpecificRow(row))return;
        if(!window.confirm('Keep '+(row.imported_program_title||row.title)+' as a report-only result? Its dollars stay in fundraiser totals; it will not count as a scheduled pledge airing or library title.'))return;
        approveReportOnlyImportRow(row);
        recomputeImportManualMatchDerivedData();renderAll();
        return;
      }
      const createButton = event.target.closest('.import-create-link-button');
      if (createButton) {
        const rowHash = createButton.getAttribute('data-row-hash') || '';
        void createAndLinkNewProgram(rowHash);
      }
    });
    els.importExistingUnlinkedBody?.addEventListener('change', (event) => {
      const select = event.target.closest('.import-existing-link-select');
      if (!select) return;
      const rowHash = select.getAttribute('data-row-hash') || '';
      const target = (imp().existingUnlinkedRows || []).find((row) => row.row_hash === rowHash);
      if (target) target.pending_link_program_id = select.value || '';
    });
    els.importExistingUnlinkedBody?.addEventListener('click', (event) => {
      const rowHash = event.target.closest('[data-row-hash]')?.getAttribute('data-row-hash') || '';
      if (!rowHash) return;
      const linkButton = event.target.closest('.import-existing-apply-button');
      if (linkButton) {
        imp().selectedExistingUnlinkedHash = rowHash;
        const select = els.importExistingUnlinkedBody.querySelector(`.import-existing-link-select[data-row-hash="${rowHash}"]`);
        const selectedRow = (imp().existingUnlinkedRows || []).find((row) => row.row_hash === rowHash);
        const selectedProgramId = select?.value || selectedRow?.pending_link_program_id || '';
        void linkExistingUnlinkedRow(rowHash, selectedProgramId).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      const markNonSpecificButton = event.target.closest('.import-existing-nonspecific-button');
      if (markNonSpecificButton) {
        imp().selectedExistingUnlinkedHash = rowHash;
        void markExistingUnlinkedRowNonSpecific(rowHash).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      const approveButton = event.target.closest('.import-existing-approve-button');
      if (approveButton) {
        imp().selectedExistingUnlinkedHash = rowHash;
        void approveExistingUnlinkedRow(rowHash).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      const deleteButton = event.target.closest('.import-existing-delete-button');
      if (deleteButton) {
        imp().selectedExistingUnlinkedHash = rowHash;
        void deleteExistingUnlinkedRow(rowHash).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      if (event.target.closest('select, option, input, textarea, button, a')) return;
      imp().selectedExistingUnlinkedHash = rowHash;
      renderExistingUnlinkedRows();
    });
    els.importSuspectBody?.addEventListener('change', (event) => {
      const select = event.target.closest('.import-suspect-link-select');
      if (!select) return;
      const suspectId = select.getAttribute('data-suspect-id') || '';
      const target = (imp().suspectRows || []).find((row) => row.id === suspectId);
      if (target) target.pending_link_program_id = select.value || '';
      imp().suspectLinkSelections = { ...(imp().suspectLinkSelections || {}), [suspectId]: (select.value || '') };
    });
    els.importSuspectBody?.addEventListener('click', (event) => {
      const suspectId = event.target.closest('[data-suspect-id]')?.getAttribute('data-suspect-id') || '';
      if (!suspectId) return;
      const linkButton = event.target.closest('.import-suspect-link-button');
      if (linkButton) {
        imp().selectedSuspectId = suspectId;
        const select = els.importSuspectBody.querySelector(`.import-suspect-link-select[data-suspect-id="${suspectId}"]`);
        const selectedRow = (imp().suspectRows || []).find((row) => row.id === suspectId);
        const selectedProgramId = select?.value || selectedRow?.pending_link_program_id || '';
        void linkSuspectRow(suspectId, selectedProgramId).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      const approveButton = event.target.closest('.import-suspect-approve-button');
      if (approveButton) {
        imp().selectedSuspectId = suspectId;
        void approveSuspectRow(suspectId).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      const deleteButton = event.target.closest('.import-suspect-delete-button');
      if (deleteButton) {
        imp().selectedSuspectId = suspectId;
        void deleteSuspectRow(suspectId).catch((error) => {
          setNotice(error?.message || String(error), 'warn');
        });
        return;
      }
      if (event.target.closest('select, option, input, textarea, button, a')) return;
      imp().selectedSuspectId = suspectId;
      renderSuspectRows();
    });
  }

  App.importsUi = {
    ensureReady,
    bindEvents,
    renderAll,
    refreshTableStatus,
    refreshLibraryTitlesForImport
  };
})();
