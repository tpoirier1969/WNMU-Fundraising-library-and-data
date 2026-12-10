(() => {
  const App = window.PledgeLib;
  const { cfg, constants, state, utils, derive } = App;

  function createClient() {
    if (state.client) return state.client;
    if (!window.supabase?.createClient) {
      throw new Error('Supabase client library did not load.');
    }
    const noStoreFetch = (input, init = {}) => fetch(input, { ...init, cache: 'no-store' });
    const authOptions = {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true
    };
    if (typeof window !== 'undefined' && window.localStorage) {
      authOptions.storage = window.localStorage;
    }
    state.client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      global: { fetch: noStoreFetch },
      auth: authOptions
    });
    return state.client;
  }

  function validateConfig() {
    const okay = Boolean(
      cfg.SUPABASE_URL &&
      cfg.SUPABASE_ANON_KEY &&
      !String(cfg.SUPABASE_URL).includes('YOUR_PROJECT')
    );
    state.configVersionMismatch = utils.buildMismatchNotice();
    state.configReady = okay;
    return okay;
  }

  async function fetchAllRows(tableName) {
    const pageSize = 1000;
    let from = 0;
    const rows = [];
    while (true) {
      const { data, error } = await state.client
        .from(tableName)
        .select('*')
        .range(from, from + pageSize - 1);
      if (error) throw error;
      const chunk = data || [];
      rows.push(...chunk);
      if (chunk.length < pageSize) break;
      from += pageSize;
    }
    return rows;
  }

  async function probeSource(candidate) {
    const { data, error } = await state.client
      .from(candidate.name)
      .select('*')
      .range(0, 0);
    return {
      ...candidate,
      okay: !error,
      error,
      count: Array.isArray(data) ? data.length : 0,
      rows: data || []
    };
  }

  async function chooseLibrarySource() {
    const probes = [];
    for (const candidate of constants.SOURCE_CANDIDATES) probes.push(await probeSource(candidate));
    state.lastProbeSummary = probes;

    const summaryProbe = probes.find((probe) => probe.name === constants.LIBRARY_VIEW) || null;
    const baseProbe = probes.find((probe) => probe.name === constants.BASE_TABLE) || null;
    state.summarySource = summaryProbe?.okay ? summaryProbe : null;
    state.baseSource = baseProbe?.okay ? baseProbe : null;

    if (baseProbe?.okay) {
      state.librarySource = {
        ...baseProbe,
        label: summaryProbe?.okay ? 'base table + summary enrichment' : (baseProbe.label || 'base table'),
        canonical: constants.BASE_TABLE,
        supplement: summaryProbe?.okay ? constants.LIBRARY_VIEW : null
      };
      return state.librarySource;
    }
    if (summaryProbe?.okay) {
      state.librarySource = {
        ...summaryProbe,
        label: summaryProbe.label || 'summary view',
        canonical: constants.LIBRARY_VIEW,
        supplement: null
      };
      return state.librarySource;
    }

    const message = probes
      .map((probe) => `${probe.name}: ${probe.error?.message || 'unavailable'}`)
      .join(' | ');
    throw new Error(message || 'Neither the base table nor the summary view could be read.');
  }

  async function chooseOptionalSource(candidates = []) {
    const probes = [];
    for (const candidate of candidates) {
      try {
        probes.push(await probeSource(candidate));
      } catch (error) {
        probes.push({ ...candidate, okay: false, error, count: 0, rows: [] });
      }
    }
    return probes.find((probe) => probe.okay && probe.count >= 0) || null;
  }

  async function refreshNonPledgeRows(force = false) {
    if (!force && state.nonPledgeLoadState === 'ready') return state.nonPledgeRows;
    if (!force && state.nonPledgeLoadState === 'loading' && state.nonPledgeLoadPromise) return state.nonPledgeLoadPromise;

    state.nonPledgeLoadState = 'loading';
    state.nonPledgeLoadPromise = (async () => {
      const source = await chooseOptionalSource(constants.NON_PLEDGE_SOURCE_CANDIDATES || []);
      if (!source) {
        state.nonPledgeRows = [];
        state.nonPledgeSource = null;
        state.nonPledgeLoadState = 'missing';
        return [];
      }
      const rows = await fetchAllRows(source.name);
      state.nonPledgeSource = source;
      state.nonPledgeRows = rows.map((row, index) => ({
        ...row,
        __external_source_name: source.name,
        __external_source_label: source.label || source.name,
        __synthetic_program_id: `nonpledge:${source.name}:${utils.normalizeLookupKey(derive.programId(row) || derive.title(row) || index) || index}`
      }));
      state.nonPledgeLoadState = 'ready';
      return state.nonPledgeRows;
    })().catch((error) => {
      state.nonPledgeRows = [];
      state.nonPledgeSource = null;
      state.nonPledgeLoadState = 'error';
      throw error;
    });

    return state.nonPledgeLoadPromise;
  }

  function buildBaseIndexes(baseRows = []) {
    const byId = new Map();
    const byLookup = new Map();
    const byTitle = new Map();

    baseRows.forEach((row) => {
      const id = utils.normalizeLookupKey(derive.programId(row));
      const lookup = utils.nolaIdentityKey(derive.nola(row), derive.title(row));
      const title = utils.normalizeLookupKey(derive.title(row));
      if (id && !byId.has(id)) byId.set(id, row);
      if (lookup && !byLookup.has(lookup)) byLookup.set(lookup, row);
      if (title && !byTitle.has(title)) byTitle.set(title, row);
    });

    return { byId, byLookup, byTitle };
  }

  function matchBaseRow(sourceRow, indexes) {
    const idKey = utils.normalizeLookupKey(derive.programId(sourceRow));
    if (idKey && indexes.byId.has(idKey)) return { row: indexes.byId.get(idKey), method: 'id' };

    const lookupKey = utils.nolaIdentityKey(derive.nola(sourceRow), derive.title(sourceRow));
    if (lookupKey && indexes.byLookup.has(lookupKey)) {
      return {
        row: indexes.byLookup.get(lookupKey),
        method: lookupKey.startsWith('nola_title:') ? 'nola_title' : 'nola'
      };
    }

    const titleKey = utils.normalizeLookupKey(derive.title(sourceRow));
    if (titleKey && indexes.byTitle.has(titleKey)) return { row: indexes.byTitle.get(titleKey), method: 'title' };

    return { row: null, method: 'none' };
  }

  function enrichResolvedFields(mergedRow, matchedBaseRow) {
    const topicPrimary = utils.firstNonEmpty(derive.topicPrimary(mergedRow), matchedBaseRow ? derive.topicPrimary(matchedBaseRow) : null);
    const topicSecondary = utils.firstNonEmpty(derive.topicSecondary(mergedRow), matchedBaseRow ? derive.topicSecondary(matchedBaseRow) : null);
    const distributor = utils.firstNonEmpty(derive.distributor(mergedRow), matchedBaseRow ? derive.distributor(matchedBaseRow) : null);

    return {
      ...mergedRow,
      __resolved_topic_primary: topicPrimary || null,
      __resolved_topic_secondary: topicSecondary || null,
      __resolved_distributor: distributor || null
    };
  }

  function buildFieldAudit(rows = []) {
    const audit = {
      rowCount: rows.length,
      missingTopicCount: 0,
      missingDistributorCount: 0,
      missingBothCount: 0,
      matchedByIdCount: 0,
      matchedByNolaCount: 0,
      matchedByTitleCount: 0,
      unmatchedSupplementCount: 0,
      topicCandidateKeys: utils.candidateKeys(rows, /(topic|subject|category|genre)/i, /(id|code|count)/i),
      distributorCandidateKeys: utils.candidateKeys(rows, /(distributor|syndicator|supplier)/i, /(id|code|count)/i)
    };

    rows.forEach((row) => {
      if (!derive.topicPrimary(row)) audit.missingTopicCount += 1;
      if (!derive.distributor(row)) audit.missingDistributorCount += 1;
      if (!derive.topicPrimary(row) && !derive.distributor(row)) audit.missingBothCount += 1;
      switch (row?.__supplement_match_method) {
        case 'id': audit.matchedByIdCount += 1; break;
        case 'nola': audit.matchedByNolaCount += 1; break;
        case 'title': audit.matchedByTitleCount += 1; break;
        default: audit.unmatchedSupplementCount += 1; break;
      }
    });

    return audit;
  }

  function mergeLibraryRows(baseRows = [], summaryRows = []) {
    if (!baseRows.length) {
      return (summaryRows || []).map((row) => ({
        ...enrichResolvedFields(row, null),
        __supplement_match_method: 'summary_only'
      }));
    }

    const summaryIndexes = buildBaseIndexes(summaryRows);
    return baseRows.map((row) => {
      const matched = matchBaseRow(row, summaryIndexes);
      const merged = utils.mergeRows(row, matched.row || {});
      return {
        ...enrichResolvedFields(merged, row),
        __supplement_match_method: matched.row ? `summary_${matched.method}` : 'base'
      };
    });
  }

  function normalizedAiringDateKey(row) {
    return utils.normalizeText(
      row?.air_date
      || row?.drive_date
      || row?.drive_start_date
      || utils.dateKeyFromDate?.(row?.aired_at)
      || ''
    );
  }

  function buildAiringHistoryIndex(airingsRows = []) {
    const byId = new Map();
    const byLookup = new Map();
    const byTitle = new Map();

    const addDate = (map, key, dateKey) => {
      const normalizedKey = utils.normalizeLookupKey(key);
      if (!normalizedKey || !dateKey) return;
      const existing = map.get(normalizedKey) || new Set();
      existing.add(dateKey);
      map.set(normalizedKey, existing);
    };

    (airingsRows || []).forEach((row) => {
      const dateKey = normalizedAiringDateKey(row);
      if (!dateKey) return;

      const idCandidates = [row?.program_id, row?.pledge_program_id, row?.id];
      idCandidates.forEach((value) => addDate(byId, value, dateKey));

      const titleCandidates = [row?.matched_library_title, row?.imported_program_title, row?.program_title, row?.title, row?.name]
        .map((value) => utils.normalizeText(value))
        .filter(Boolean);
      const nolaCandidates = [row?.nola_code, row?.nola, row?.program_nola]
        .map((value) => utils.normalizeText(value))
        .filter(Boolean);

      titleCandidates.forEach((title) => addDate(byTitle, title, dateKey));
      nolaCandidates.forEach((nola) => {
        titleCandidates.forEach((title) => {
          const lookupKey = utils.nolaIdentityKey(nola, title);
          if (lookupKey) addDate(byLookup, lookupKey, dateKey);
        });
      });
    });

    return { byId, byLookup, byTitle };
  }

  function sortedAiringDateKeys(dateSet) {
    return [...(dateSet || [])]
      .filter(Boolean)
      .sort((a, b) => String(b).localeCompare(String(a)));
  }

  function resolveAiringDateKeysForRow(row, historyIndex) {
    if (!row || !historyIndex) return [];
    const idKey = utils.normalizeLookupKey(derive.programId(row));
    if (idKey && historyIndex.byId.has(idKey)) return sortedAiringDateKeys(historyIndex.byId.get(idKey));

    const lookupKey = utils.nolaIdentityKey(derive.nola(row), derive.title(row));
    if (lookupKey && historyIndex.byLookup.has(lookupKey)) return sortedAiringDateKeys(historyIndex.byLookup.get(lookupKey));

    const titleKey = utils.normalizeLookupKey(derive.title(row));
    if (titleKey && historyIndex.byTitle.has(titleKey)) return sortedAiringDateKeys(historyIndex.byTitle.get(titleKey));

    return [];
  }

  function buildProgramAiringPerformanceIndex(airingsRows = []) {
    const byId = new Map();
    const byLookup = new Map();
    const byTitle = new Map();

    const addRow = (map, key, row) => {
      const normalizedKey = utils.normalizeLookupKey(key);
      if (!normalizedKey || !row) return;
      const existing = map.get(normalizedKey) || [];
      if (!existing.includes(row)) existing.push(row);
      map.set(normalizedKey, existing);
    };

    (airingsRows || []).forEach((row) => {
      if (!row || utils.isNonSpecificRow(row)) return;
      const idCandidates = [row?.pledge_program_id, row?.manual_match_program_id, row?.program_id]
        .map((value) => utils.normalizeText(value))
        .filter(Boolean);
      const titleCandidates = [row?.matched_library_title, row?.imported_program_title, row?.program_title, row?.title, row?.name]
        .map((value) => utils.normalizeText(value))
        .filter(Boolean);
      const nolaCandidates = [row?.nola_code, row?.nola, row?.program_nola]
        .map((value) => utils.normalizeText(value))
        .filter(Boolean);

      idCandidates.forEach((value) => addRow(byId, value, row));
      titleCandidates.forEach((title) => addRow(byTitle, title, row));
      nolaCandidates.forEach((nola) => {
        titleCandidates.forEach((title) => {
          const lookupKey = utils.nolaIdentityKey(nola, title);
          if (lookupKey) addRow(byLookup, lookupKey, row);
        });
      });
    });

    return { byId, byLookup, byTitle };
  }

  function resolveAiringRowsForLibraryRow(row, performanceIndex) {
    if (!row || !performanceIndex) return [];
    const idKey = utils.normalizeLookupKey(derive.programId(row));
    if (idKey && performanceIndex.byId.has(idKey)) return performanceIndex.byId.get(idKey);

    const lookupKey = utils.nolaIdentityKey(derive.nola(row), derive.title(row));
    if (lookupKey && performanceIndex.byLookup.has(lookupKey)) return performanceIndex.byLookup.get(lookupKey);

    const titleKey = utils.normalizeLookupKey(derive.title(row));
    if (titleKey && performanceIndex.byTitle.has(titleKey)) return performanceIndex.byTitle.get(titleKey);

    return [];
  }

  function libraryRateDurationMinutes(row = {}, airing = {}) {
    const seconds = Number(utils.firstNonEmpty(row?.actual_runtime_seconds, row?.runtime_seconds, row?.actual_runtime));
    if (Number.isFinite(seconds) && seconds > 0) return seconds / 60;
    const actualMinutes = Number(utils.firstNonEmpty(row?.actual_runtime_minutes, row?.runtime_minutes, row?.length_minutes));
    if (Number.isFinite(actualMinutes) && actualMinutes > 0) return actualMinutes;
    const bucket = Number(row?.length_bucket_minutes || 0);
    if (Number.isFinite(bucket) && bucket > 0) return bucket;
    const importedMinutes = Number(airing?.program_minutes || 0);
    return Number.isFinite(importedMinutes) && importedMinutes > 0 ? importedMinutes : null;
  }

  function libraryRateFundraiserKey(airing = {}) {
    const label = utils.normalizeText(utils.firstNonEmpty(
      airing?.fundraiser_label,
      airing?.fundraiser_name,
      airing?.drive_label,
      airing?.drive_name
    ));
    if (label) return `label:${utils.normalizeLookupKey(label)}`;

    const start = utils.normalizeText(utils.firstNonEmpty(airing?.drive_start_date, airing?.fundraiser_start_date, '')).slice(0, 10);
    const end = utils.normalizeText(utils.firstNonEmpty(airing?.drive_end_date, airing?.fundraiser_end_date, '')).slice(0, 10);
    if (start || end) return `range:${start}|${end}`;

    const dateKey = normalizedAiringDateKey(airing);
    if (dateKey) return `month:${dateKey.slice(0, 7)}`;
    return '';
  }

  function libraryProgramAveragePledgeHour(row = {}, performanceIndex = null) {
    const airings = resolveAiringRowsForLibraryRow(row, performanceIndex);
    if (!airings.length) return null;
    const byFundraiser = new Map();
    airings.forEach((airing) => {
      const key = libraryRateFundraiserKey(airing);
      if (!key) return;
      if (!byFundraiser.has(key)) byFundraiser.set(key, []);
      byFundraiser.get(key).push(airing);
    });

    const rates = [];
    byFundraiser.forEach((fundraiserAirings) => {
      const durations = fundraiserAirings.map((airing) => libraryRateDurationMinutes(row, airing));
      // Match the analytics guardrail: do not turn a fundraiser with missing
      // duration into a partial $/pledge-hour observation.
      if (!durations.length || durations.some((minutes) => !(Number(minutes) > 0))) return;
      const minutes = durations.reduce((sum, value) => sum + Number(value || 0), 0);
      if (!(minutes > 0)) return;
      const dollars = fundraiserAirings.reduce((sum, airing) => sum + Number(utils.firstNonEmpty(
        airing?.dollars,
        airing?.contribution_amount,
        airing?.broadcast_dollars,
        0
      ) || 0), 0);
      rates.push((dollars * 60) / minutes);
    });

    if (!rates.length) return null;
    return rates.reduce((sum, value) => sum + value, 0) / rates.length;
  }

  function attachAiringHistory(rows = [], historyIndex = null, performanceIndex = null) {
    return (rows || []).map((row) => {
      const dateKeys = resolveAiringDateKeysForRow(row, historyIndex);
      const display = dateKeys.length
        ? dateKeys.map((value) => utils.formatDate(value, value)).join(' · ')
        : '';
      const averagePledgeHour = libraryProgramAveragePledgeHour(row, performanceIndex);
      return {
        ...row,
        all_air_dates_display: display || utils.normalizeText(row?.all_air_dates_display || ''),
        all_air_dates_latest: dateKeys[0] || utils.firstNonEmpty(row?.all_air_dates_latest, row?.last_air_date, row?.last_aired_at, row?.last_aired, row?.aired_at, row?.air_date) || '',
        all_air_dates_count: dateKeys.length,
        __avg_dollars_per_pledge_hour: Number.isFinite(averagePledgeHour) ? averagePledgeHour : null
      };
    });
  }

  let libraryAiringHistoryPromise = null;

  function applyLibraryAiringHistory(airingsRows = []) {
    const historyIndex = buildAiringHistoryIndex(airingsRows);
    const performanceIndex = buildProgramAiringPerformanceIndex(airingsRows);
    state.baseRows = attachAiringHistory(state.baseRows, historyIndex, performanceIndex);
    state.rawRows = attachAiringHistory(state.rawRows, historyIndex, performanceIndex);
    return state.rawRows;
  }

  async function refreshAiringHistory() {
    const sharedRows = Array.isArray(state.scheduleImportedAiringsCache)
      ? state.scheduleImportedAiringsCache
      : null;
    if (sharedRows) return applyLibraryAiringHistory(sharedRows);
    if (libraryAiringHistoryPromise) return libraryAiringHistoryPromise;

    libraryAiringHistoryPromise = (async () => {
      const airingsRows = await fetchAllRows(constants.AIRINGS_TABLE);
      return applyLibraryAiringHistory(airingsRows);
    })();

    try {
      return await libraryAiringHistoryPromise;
    } finally {
      libraryAiringHistoryPromise = null;
    }
  }

  async function refreshRawRows() {
    const source = await chooseLibrarySource();
    let baseRows = [];
    let summaryRows = [];

    if (state.baseSource?.okay) {
      try {
        baseRows = await fetchAllRows(constants.BASE_TABLE);
      } catch (error) {
        console.warn('Canonical base-table fetch failed.', error);
      }
    }
    if (state.summarySource?.okay) {
      try {
        summaryRows = await fetchAllRows(constants.LIBRARY_VIEW);
      } catch (error) {
        console.warn('Summary enrichment fetch failed.', error);
      }
    }

    let mergedRows = [];
    if (!baseRows.length && source.name === constants.LIBRARY_VIEW && summaryRows.length) {
      state.baseRows = [];
      mergedRows = mergeLibraryRows([], summaryRows);
      state.rawRows = mergedRows;
    } else {
      state.baseRows = baseRows;
      mergedRows = mergeLibraryRows(baseRows, summaryRows);
      state.rawRows = mergedRows;
    }

    state.fieldAudit = buildFieldAudit(state.rawRows);
    resetDetailCaches();
    return state.rawRows;
  }

  function getProbeStatusMessage() {
    const source = state.librarySource;
    const summaryBits = state.lastProbeSummary.map((probe) => {
      if (!probe.okay) return `${probe.name}: ${probe.error?.message || 'unreadable'}`;
      return `${probe.name}: ${utils.formatCount(probe.count)} row${probe.count === 1 ? '' : 's'}`;
    });
    const prefix = source
      ? `Using ${source.label || source.name} as the canonical library source.`
      : 'No readable data source selected.';

    const auditBits = [];
    if (state.fieldAudit.rowCount) {
      auditBits.push(`topic gaps: ${utils.formatCount(state.fieldAudit.missingTopicCount)}`);
      auditBits.push(`distributor gaps: ${utils.formatCount(state.fieldAudit.missingDistributorCount)}`);
      if (state.baseRows.length && state.summarySource?.okay) {
        auditBits.push(`base rows kept: ${utils.formatCount(state.baseRows.length)}`);
      }
    }

    return [prefix, ...summaryBits, ...auditBits].join(' ');
  }

  async function fetchOneById(tableName, programId) {
    if (!programId) return { data: null, error: null };
    const attempts = ['id', 'program_id'];
    for (const field of attempts) {
      const response = await state.client.from(tableName).select('*').eq(field, programId).maybeSingle();
      if (!response.error) return response;
      if (!/column .* does not exist|schema cache/i.test(response.error.message || '')) return response;
    }
    return { data: null, error: new Error(`Unable to match ${tableName} rows to a program id.`) };
  }

  function resetDetailCaches() {
    state.detailCache = {};
    state.detailPending = {};
    state.detailQueryHints = {};
  }

  function resolveProgramSummaryRow(programId) {
    return App.programLinks?.resolveRow?.(programId)
      || state.rawRows.find((row) => String(derive.programId(row)) === String(programId))
      || null;
  }

  function resolveProgramSnapshot(programId) {
    if (!programId) return null;
    const cachedProgram = state.detailCache?.[programId]?.program || null;
    const summaryRow = resolveProgramSummaryRow(programId);
    const merged = utils.mergeRows(summaryRow || {}, cachedProgram || {});
    if (!Object.keys(merged || {}).length) return null;
    return enrichResolvedFields(merged, cachedProgram || summaryRow || {});
  }

  function buildDetailContext(programId, row = {}) {
    return {
      programId,
      nola: derive.nola(row),
      title: derive.title(row)
    };
  }

  function prioritizeFieldAttempts(tableName, fieldAttempts = []) {
    const hint = state.detailQueryHints?.[tableName];
    if (!hint?.field) return fieldAttempts;
    return [...fieldAttempts].sort((a, b) => {
      const aScore = a[0] === hint.field ? 0 : 1;
      const bScore = b[0] === hint.field ? 0 : 1;
      return aScore - bScore;
    });
  }

  function prioritizeOrderAttempts(tableName, orderAttempts = []) {
    const hint = state.detailQueryHints?.[tableName];
    if (!hint || !Object.prototype.hasOwnProperty.call(hint, 'orderField')) return orderAttempts;
    return [...orderAttempts].sort((a, b) => {
      const normalize = (value) => value || '';
      const aScore = normalize(a) === normalize(hint.orderField) ? 0 : 1;
      const bScore = normalize(b) === normalize(hint.orderField) ? 0 : 1;
      return aScore - bScore;
    });
  }

  function cacheDetailQueryHint(tableName, field, orderField) {
    if (!tableName || !field) return;
    state.detailQueryHints[tableName] = { field, orderField: orderField || null };
  }

  function needsContextRetry(initialContext = {}, enrichedContext = {}) {
    return utils.normalizeLookupKey(initialContext.nola) !== utils.normalizeLookupKey(enrichedContext.nola)
      || utils.normalizeLookupKey(initialContext.title) !== utils.normalizeLookupKey(enrichedContext.title);
  }

  function isLookupOnlyProgram(programId) {
    return String(programId || '').startsWith('lookup:');
  }

  function buildDetailWarnings(baseResp, timingResp, driveResp, airingsResp) {
    const warnings = [];
    if (baseResp?.error && !baseResp?.data) warnings.push(`Base row read warning: ${baseResp.error.message}`);
    if (timingResp?.error) warnings.push(`Timing read warning: ${timingResp.error.message}`);
    if (driveResp?.error) warnings.push(`Drive history read warning: ${driveResp.error.message}`);
    if (airingsResp?.error) warnings.push(`Air history read warning: ${airingsResp.error.message}`);
    return warnings;
  }

  function isSchemaOnlyError(message) {
    return /column .* does not exist|schema cache/i.test(message || '');
  }

  async function fetchManyByAttempts(tableName, rawFieldAttempts = [], orderFields = [], ascending = true) {
    const fieldAttempts = prioritizeFieldAttempts(tableName, (Array.isArray(rawFieldAttempts) ? rawFieldAttempts : []).filter((entry) => Array.isArray(entry) && !utils.isBlank(entry[1])));
    const normalizedOrderFields = Array.isArray(orderFields)
      ? orderFields.filter(Boolean)
      : [orderFields].filter(Boolean);
    const orderAttempts = prioritizeOrderAttempts(tableName, [...normalizedOrderFields, null]);

    let lastError = null;
    let sawSchemaOnlyError = false;
    for (const [field, value] of fieldAttempts) {
      for (const orderField of orderAttempts) {
        let query = state.client.from(tableName).select('*').eq(field, value);
        if (orderField) query = query.order(orderField, { ascending });
        const response = await query;
        if (!response.error && Array.isArray(response.data) && response.data.length) {
          cacheDetailQueryHint(tableName, field, orderField);
          return response;
        }
        if (!response.error) {
          lastError = null;
          continue;
        }
        lastError = response.error;
        if (isSchemaOnlyError(response.error.message || '')) {
          sawSchemaOnlyError = true;
          continue;
        }
        break;
      }
    }
    if (lastError && sawSchemaOnlyError && isSchemaOnlyError(lastError.message || '')) {
      return { data: [], error: null };
    }
    return { data: [], error: lastError };
  }

  async function fetchManyByContext(tableName, context = {}, orderFields = [], ascending = true, options = {}) {
    const rawFieldAttempts = [
      ['program_id', context.programId],
      ['pledge_program_id', context.programId],
      ...(options.allowIdField === false ? [] : [['id', context.programId]]),
      ['nola_code', context.nola],
      ['nola', context.nola],
      ['program_nola', context.nola],
      ...(options.allowTitleFields === false ? [] : [
        ['title', context.title],
        ['program_title', context.title],
        ['name', context.title]
      ])
    ];
    return fetchManyByAttempts(tableName, rawFieldAttempts, orderFields, ascending);
  }

  async function fetchManyByFieldIn(tableName, field, values = [], orderFields = [], ascending = true) {
    const uniqueValues = [...new Set((Array.isArray(values) ? values : [values])
      .map((value) => utils.isBlank(value) ? '' : `${value}`.trim())
      .filter(Boolean))];
    if (!field || !uniqueValues.length) return { data: [], error: null, field };
    const normalizedOrderFields = Array.isArray(orderFields)
      ? orderFields.filter(Boolean)
      : [orderFields].filter(Boolean);
    const orderAttempts = prioritizeOrderAttempts(tableName, [...normalizedOrderFields, null]);
    let lastError = null;
    let sawSchemaOnlyError = false;
    for (const orderField of orderAttempts) {
      let query = state.client.from(tableName).select('*').in(field, uniqueValues);
      if (orderField) query = query.order(orderField, { ascending });
      const response = await query;
      if (!response.error) {
        if (Array.isArray(response.data)) {
          cacheDetailQueryHint(tableName, field, orderField);
          return { ...response, field };
        }
        lastError = null;
        continue;
      }
      lastError = response.error;
      if (isSchemaOnlyError(response.error.message || '')) {
        sawSchemaOnlyError = true;
        continue;
      }
      break;
    }
    if (lastError && sawSchemaOnlyError && isSchemaOnlyError(lastError.message || '')) {
      return { data: [], error: null, field };
    }
    return { data: [], error: lastError, field };
  }

  async function fetchManyByFieldSet(tableName, fields = [], values = [], orderFields = [], ascending = true) {
    const fieldAttempts = prioritizeFieldAttempts(tableName, (Array.isArray(fields) ? fields : [fields]).filter(Boolean).map((field) => [field, true]));
    let lastError = null;
    let sawSchemaOnlyError = false;
    for (const [field] of fieldAttempts) {
      const response = await fetchManyByFieldIn(tableName, field, values, orderFields, ascending);
      if (!response.error && Array.isArray(response.data) && response.data.length) return response;
      if (!response.error) {
        lastError = null;
        continue;
      }
      lastError = response.error;
      if (isSchemaOnlyError(response.error.message || '')) {
        sawSchemaOnlyError = true;
        continue;
      }
      break;
    }
    if (lastError && sawSchemaOnlyError && isSchemaOnlyError(lastError.message || '')) {
      return { data: [], error: null, field: null };
    }
    return { data: [], error: lastError, field: null };
  }

  function groupRowsByField(rows = [], field = '') {
    const map = new Map();
    (Array.isArray(rows) ? rows : []).forEach((row) => {
      const key = utils.isBlank(row?.[field]) ? '' : `${row[field]}`.trim();
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    });
    return map;
  }

  async function fetchManyByTitleFallback(tableName, context = {}, orderFields = [], ascending = true) {
    const rawFieldAttempts = [
      ['title', context.title],
      ['program_title', context.title],
      ['name', context.title]
    ];
    return fetchManyByAttempts(tableName, rawFieldAttempts, orderFields, ascending);
  }

  function timingRowMergeKey(row = {}, fallbackIndex = 0) {
    const stableId = utils.firstNonEmpty(row.id, row.timing_id, row.segment_id, row.source_row_number);
    if (!utils.isBlank(stableId)) return `id:${stableId}`;
    return [
      utils.firstNonEmpty(row.program_id, row.pledge_program_id, row.program_title, row.title, row.name, ''),
      utils.firstNonEmpty(row.segment_number, row.slot_number, fallbackIndex + 1),
      utils.firstNonEmpty(row.program_segment_length_seconds, row.segment_seconds, row.act_seconds, ''),
      utils.firstNonEmpty(row.pledge_break_seconds, row.break_length_seconds, row.break_seconds, ''),
      utils.firstNonEmpty(row.local_cutin_seconds, row.local_cutin, row.local_cutin_length_seconds, ''),
      utils.firstNonEmpty(row.notes, row.description, row.segment_title, row.segment_name, row.timing_note, row.timing_notes, '')
    ].map((value) => `${value ?? ''}`).join('|');
  }

  function mergeTimingRows(...lists) {
    const merged = [];
    const seen = new Set();
    lists.forEach((list) => {
      (Array.isArray(list) ? list : []).forEach((row, index) => {
        const key = timingRowMergeKey(row, index);
        if (seen.has(key)) return;
        seen.add(key);
        merged.push(row);
      });
    });
    return merged;
  }

  async function fetchProgramDetailsBatch(programIds = [], options = {}) {
    const requestedIds = [...new Set((Array.isArray(programIds) ? programIds : [programIds])
      .map((value) => `${value || ''}`.trim())
      .filter(Boolean))];
    const useCache = options.useCache !== false;
    const resultMap = {};
    requestedIds.forEach((programId) => {
      if (useCache && state.detailCache[programId]) {
        resultMap[programId] = state.detailCache[programId];
      }
    });
    const pendingIds = requestedIds.filter((programId) => !(useCache && state.detailCache[programId]) && !isLookupOnlyProgram(programId));
    const lookupOnlyIds = requestedIds.filter((programId) => isLookupOnlyProgram(programId));
    lookupOnlyIds.forEach((programId) => {
      const summaryRow = resolveProgramSummaryRow(programId);
      const detailProgram = enrichResolvedFields(utils.mergeRows(summaryRow || {}, {}), summaryRow || {});
      resultMap[programId] = {
        program: Object.keys(detailProgram).length ? detailProgram : null,
        timings: [],
        driveResults: [],
        airings: [],
        warnings: []
      };
      if (useCache) state.detailCache[programId] = resultMap[programId];
    });
    if (!pendingIds.length) return resultMap;

    const baseResp = await fetchManyByFieldIn(constants.BASE_TABLE, 'id', pendingIds, [], true);
    const timingResp = await fetchManyByFieldSet(constants.TIMING_TABLE, ['program_id', 'pledge_program_id'], pendingIds, ['segment_number', 'slot_number'], true);
    const driveResp = await fetchManyByFieldSet(constants.DRIVE_RESULTS_TABLE, ['program_id', 'pledge_program_id'], pendingIds, ['drive_order', 'drive_date', 'aired_at', 'created_at'], false);
    const airingsResp = await fetchManyByFieldSet(constants.AIRINGS_TABLE, ['program_id', 'pledge_program_id'], pendingIds, ['aired_at', 'air_date', 'drive_date', 'created_at'], false);

    const baseById = new Map((baseResp.data || []).map((row) => [`${row?.id || ''}`.trim(), row]));
    const timingField = timingResp.field || 'program_id';
    const driveField = driveResp.field || 'program_id';
    const airingsField = airingsResp.field || 'program_id';
    const timingsByProgram = groupRowsByField(timingResp.data || [], timingField);
    const drivesByProgram = groupRowsByField(driveResp.data || [], driveField);
    const airingsByProgram = groupRowsByField(airingsResp.data || [], airingsField);

    pendingIds.forEach((programId) => {
      const summaryRow = resolveProgramSummaryRow(programId);
      const baseRow = baseById.get(programId) || null;
      const detailProgram = enrichResolvedFields(utils.mergeRows(summaryRow || {}, baseRow || {}), baseRow || summaryRow || {});
      const detail = {
        program: Object.keys(detailProgram).length ? detailProgram : null,
        timings: timingsByProgram.get(programId) || [],
        driveResults: drivesByProgram.get(programId) || [],
        airings: canonicalizeImportedAirings(airingsByProgram.get(programId) || []),
        warnings: buildDetailWarnings(baseResp, timingResp, driveResp, airingsResp)
      };
      resultMap[programId] = detail;
      if (useCache) state.detailCache[programId] = detail;
    });

    return resultMap;
  }

  async function fetchProgramDetail(programId, options = {}) {
    if (!programId) return { program: null, timings: [], driveResults: [], airings: [], warnings: [] };
    const useCache = options.useCache !== false;
    if (useCache && state.detailCache[programId]) return state.detailCache[programId];
    if (useCache && state.detailPending[programId]) return state.detailPending[programId];

    const detailPromise = (async () => {
      const summaryRow = resolveProgramSummaryRow(programId);
      const initialContext = buildDetailContext(programId, summaryRow || {});
      const basePromise = isLookupOnlyProgram(programId)
        ? Promise.resolve({ data: null, error: null })
        : fetchOneById(constants.BASE_TABLE, programId);
      const sectionPromise = Promise.all([
        fetchManyByContext(constants.TIMING_TABLE, initialContext, ['segment_number', 'slot_number'], true, { allowTitleFields: false, allowIdField: false }),
        fetchManyByContext(constants.DRIVE_RESULTS_TABLE, initialContext, ['drive_order', 'drive_date', 'aired_at', 'created_at'], false, { allowIdField: false }),
        fetchManyByContext(constants.AIRINGS_TABLE, initialContext, ['aired_at', 'air_date', 'drive_date', 'created_at'], false, { allowTitleFields: false, allowIdField: false })
      ]);

      const baseResp = await basePromise;
      let [timingResp, driveResp, airingsResp] = await sectionPromise;

      const contextRow = utils.mergeRows(summaryRow || {}, baseResp.data || {});
      const enrichedContext = buildDetailContext(programId, contextRow);

      if (needsContextRetry(initialContext, enrichedContext)) {
        if (!(timingResp.data || []).length) {
          timingResp = await fetchManyByContext(constants.TIMING_TABLE, enrichedContext, ['segment_number', 'slot_number'], true, { allowTitleFields: false, allowIdField: false });
        }
        if (!(driveResp.data || []).length) {
          driveResp = await fetchManyByContext(constants.DRIVE_RESULTS_TABLE, enrichedContext, ['drive_order', 'drive_date', 'aired_at', 'created_at'], false, { allowIdField: false });
        }
        if (!(airingsResp.data || []).length) {
          airingsResp = await fetchManyByContext(constants.AIRINGS_TABLE, enrichedContext, ['aired_at', 'air_date', 'drive_date', 'created_at'], false, { allowTitleFields: false, allowIdField: false });
        }
      }

      const sparseTimingRows = (timingResp.data || []).length <= 1;
      if (sparseTimingRows && !utils.isBlank(enrichedContext.title)) {
        const titleTimingResp = await fetchManyByTitleFallback(constants.TIMING_TABLE, enrichedContext, ['segment_number', 'slot_number'], true);
        const mergedTimingRows = mergeTimingRows(timingResp.data || [], titleTimingResp.data || []);
        if (mergedTimingRows.length > (timingResp.data || []).length) {
          timingResp = {
            data: mergedTimingRows,
            error: timingResp.error || titleTimingResp.error || null
          };
        }
      }

      const detailProgram = enrichResolvedFields(utils.mergeRows(summaryRow || {}, baseResp.data || {}), baseResp.data || summaryRow || {});
      const detail = {
        program: Object.keys(detailProgram).length ? detailProgram : null,
        timings: timingResp.data || [],
        driveResults: driveResp.data || [],
        airings: canonicalizeImportedAirings(airingsResp.data || []),
        warnings: buildDetailWarnings(baseResp, timingResp, driveResp, airingsResp)
      };
      state.detailCache[programId] = detail;
      return detail;
    })();

    if (useCache) state.detailPending[programId] = detailPromise;
    try {
      return await detailPromise;
    } finally {
      if (useCache) delete state.detailPending[programId];
    }
  }

  function resolveDatabaseProgramId(programId) {
    const direct = String(programId || '').trim();
    const resolvedRow = App.programLinks?.resolveRow?.(direct) || resolveProgramSummaryRow(direct) || null;
    return String(utils.firstNonEmpty(resolvedRow?.id, resolvedRow?.program_id, direct)).trim();
  }

  async function updateByReference(reference = {}, payload = {}) {
    const cleanedPayload = { ...payload };
    const attempts = [];
    const seen = new Set();

    const addAttempt = (label, kind, value) => {
      const key = `${kind}:${label}:${Array.isArray(value) ? JSON.stringify(value) : String(value || '')}`;
      if (seen.has(key)) return;
      seen.add(key);
      attempts.push({ label, kind, value });
    };

    const directId = String(utils.firstNonEmpty(reference?.id, '')).trim();
    const programId = String(utils.firstNonEmpty(reference?.program_id, reference?.programId, '')).trim();
    const nola = utils.normalizeText(utils.firstNonEmpty(reference?.nola_code, reference?.nola, ''));
    const title = utils.normalizeText(utils.firstNonEmpty(reference?.title, reference?.program_title, ''));

    if (directId) addAttempt('id', 'eq', directId);
    if (programId && programId !== directId) addAttempt('program_id', 'eq', programId);
    if (nola && title) addAttempt('nola_title', 'pair', [nola, title]);
    if (nola) addAttempt('nola_code', 'eq', nola);

    let lastResponse = { data: null, error: new Error('No usable program identifier was available.') };
    for (const attempt of attempts) {
      let attemptPayload = { ...cleanedPayload };
      let safety = 0;
      while (safety < 12) {
        safety += 1;
        let query = state.client.from(constants.BASE_TABLE).update(attemptPayload);
        if (attempt.kind === 'pair') {
          const [nolaValue, titleValue] = attempt.value;
          query = query.eq('nola_code', nolaValue).eq('title', titleValue);
        } else {
          query = query.eq(attempt.label, attempt.value);
        }
        const response = await query.select('*').limit(2);
        lastResponse = response;
        if (response.error) {
          const message = String(response.error.message || '').toLowerCase();
          if ((attempt.label === 'program_id') && (message.includes('column') && message.includes('program_id'))) {
            break;
          }
          const missingColumn = extractMissingColumnName(response.error);
          if (missingColumn && Object.prototype.hasOwnProperty.call(attemptPayload, missingColumn)) {
            attemptPayload = omitKeys(attemptPayload, [missingColumn]);
            continue;
          }
          return response;
        }
        if (Array.isArray(response.data) && response.data.length) return response;
        break;
      }
    }
    return lastResponse;
  }

  async function updateProgram(programId, payload) {
    const resolvedRow = App.programLinks?.resolveRow?.(programId) || resolveProgramSummaryRow(programId) || null;
    const resolvedId = resolveDatabaseProgramId(programId);
    return updateByReference({
      id: utils.firstNonEmpty(resolvedRow?.id, resolvedId),
      program_id: resolvedRow?.program_id,
      nola_code: utils.firstNonEmpty(resolvedRow?.nola_code, resolvedRow?.nola),
      title: utils.firstNonEmpty(resolvedRow?.title, resolvedRow?.program_title)
    }, payload);
  }


  function applyProgramUpdateLocally(programId, savedRow = {}, requestedPayload = {}) {
    const key = String(programId || derive.programId(savedRow) || '').trim();
    if (!key) return null;

    const patch = { ...savedRow, ...requestedPayload };
    if (Object.prototype.hasOwnProperty.call(patch, 'topic_primary')) {
      patch.__resolved_topic_primary = patch.topic_primary || null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'topic_secondary')) {
      patch.__resolved_topic_secondary = patch.topic_secondary || null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'distributor')) {
      patch.__resolved_distributor = patch.distributor || null;
    }

    const matches = (row) => String(derive.programId(row) || row?.id || row?.program_id || '').trim() === key;
    const applyPatch = (row) => {
      if (!row || typeof row !== 'object') return;
      Object.assign(row, patch);
    };

    (state.baseRows || []).forEach((row) => { if (matches(row)) applyPatch(row); });
    (state.rawRows || []).forEach((row) => { if (matches(row)) applyPatch(row); });
    (state.rows || []).forEach((row) => { if (matches(row)) applyPatch(row); });
    if (state.currentDetailProgram && matches(state.currentDetailProgram)) applyPatch(state.currentDetailProgram);

    state.fieldAudit = buildFieldAudit(state.rawRows || []);
    return patch;
  }

  function isSchemaColumnError(error) {
    return /column .* does not exist|schema cache/i.test(error?.message || '');
  }

  function uniqueDeleteCandidates(programId, resolvedRow = null) {
    const direct = String(programId || '').trim();
    const row = resolvedRow || App.programLinks?.resolveRow?.(direct) || resolveProgramSummaryRow(direct) || null;
    const candidates = [
      row?.program_id,
      row?.pledge_program_id,
      row?.id,
      direct,
      resolveDatabaseProgramId(direct)
    ];
    const seen = new Set();
    return candidates
      .map((value) => String(value || '').trim())
      .filter((value) => value && !value.startsWith('lookup:') && !value.startsWith('nonpledge:'))
      .filter((value) => {
        if (seen.has(value)) return false;
        seen.add(value);
        return true;
      });
  }

  async function findSingleDeleteTarget(field, value) {
    const response = await state.client
      .from(constants.BASE_TABLE)
      .select('*')
      .eq(field, value)
      .limit(2);

    if (response.error) return response;
    const rows = Array.isArray(response.data) ? response.data : [];
    if (rows.length === 0) return { data: null, error: null };
    if (rows.length > 1) {
      return {
        data: rows,
        error: new Error(`Delete target is not unique: ${constants.BASE_TABLE}.${field} matched ${rows.length} rows.`)
      };
    }
    return { data: rows[0], error: null };
  }

  async function deleteConfirmedTarget(targetRow = {}, fallbackField = 'id', fallbackValue = '') {
    const targetId = String(utils.firstNonEmpty(targetRow?.id, '')).trim();
    let query = state.client.from(constants.BASE_TABLE).delete();
    if (targetId) query = query.eq('id', targetId);
    else query = query.eq(fallbackField, fallbackValue);

    const response = await query.select('*');
    if (response.error) return response;
    const rows = Array.isArray(response.data) ? response.data : [];
    if (rows.length !== 1) {
      const targetLabel = targetId ? `id=${targetId}` : `${fallbackField}=${fallbackValue}`;
      const message = rows.length === 0
        ? `Found one matching row in ${constants.BASE_TABLE} before delete, but Supabase deleted/returned 0 rows for ${targetLabel}. This usually means DELETE is blocked by RLS policy or table grants for the authenticated role on ${constants.BASE_TABLE}.`
        : `Delete did not confirm exactly one removed row from ${constants.BASE_TABLE}; Supabase returned ${rows.length} rows.`;
      return {
        ...response,
        error: new Error(message)
      };
    }
    return { ...response, deletedRow: rows[0] };
  }

  async function deleteProgram(programId) {
    const resolvedRow = App.programLinks?.resolveRow?.(programId) || resolveProgramSummaryRow(programId) || null;
    const candidates = uniqueDeleteCandidates(programId, resolvedRow);

    if (!candidates.length) {
      return { data: null, error: new Error('Could not find an exact database row ID for this program. Nothing was deleted.') };
    }

    const attempts = [];

    for (const candidate of candidates) {
      attempts.push(`id=${candidate}`);
      const byId = await findSingleDeleteTarget('id', candidate);
      if (byId.error) return { ...byId, attempts };
      if (byId.data) {
        const deleted = await deleteConfirmedTarget(byId.data, 'id', candidate);
        return { ...deleted, attempts };
      }

      attempts.push(`program_id=${candidate}`);
      const byProgramId = await findSingleDeleteTarget('program_id', candidate);
      if (byProgramId.error) {
        if (isSchemaColumnError(byProgramId.error)) continue;
        return { ...byProgramId, attempts };
      }
      if (byProgramId.data) {
        const deleted = await deleteConfirmedTarget(byProgramId.data, 'program_id', candidate);
        return { ...deleted, attempts };
      }
    }

    return {
      data: [],
      attempts,
      error: new Error(`No matching row was found in ${constants.BASE_TABLE}. Tried ${attempts.join(', ')}. The detail record may be coming from a summary/import row rather than the base program table.`)
    };
  }

  async function unarchiveProgram(reference = {}, payload = {}) {
    const cleanedPayload = { ...payload };
    const directId = String(utils.firstNonEmpty(reference?.id, '')).trim();
    const programId = String(utils.firstNonEmpty(reference?.program_id, reference?.programId, '')).trim();

    if (!directId && !programId) {
      return { data: null, error: new Error('Could not find an exact program row ID to clear archive state.') };
    }

    const attempts = [];
    if (directId) attempts.push(['id', directId]);
    if (programId && programId !== directId) attempts.push(['program_id', programId]);

    let lastResponse = { data: null, error: new Error('Could not find an exact program row to clear archive state.') };
    for (const [field, value] of attempts) {
      let query = state.client.from(constants.BASE_TABLE).update(cleanedPayload).eq(field, value);
      const response = await query.select('id, program_id, nola_code, title, rights_end, status, library_state, is_archived, archived, inactive_flag').maybeSingle();
      lastResponse = response;
      if (response.error) {
        const message = String(response.error.message || '').toLowerCase();
        if (field === 'program_id' && message.includes('column') && message.includes('program_id')) continue;
        return response;
      }
      if (response.data) return response;
    }
    return lastResponse;
  }

  function sanitizeTimingRow(row = {}) {
    const clone = { ...row };
    delete clone.created_at;
    delete clone.updated_at;
    delete clone.program_title;
    delete clone.__draft_row;
    delete clone.act_offset_seconds;
    Object.keys(clone).forEach((key) => {
      if (clone[key] === '') clone[key] = null;
    });
    return clone;
  }

  function timingRowHasMeaningfulContent(row = {}) {
    const note = utils.normalizeText(utils.firstNonEmpty(row?.notes, row?.description, row?.segment_title, row?.segment_name, row?.timing_note, row?.timing_notes, ''));
    return [
      row?.act_seconds,
      row?.program_segment_length_seconds,
      row?.segment_seconds,
      row?.break_seconds,
      row?.pledge_break_seconds,
      row?.break_length_seconds,
      row?.local_cutin_seconds,
      row?.local_cutin,
      row?.local_cutin_length_seconds
    ].some((value) => Number.isFinite(Number(value)) && Number(value) >= 0) || Boolean(note);
  }

  function timingDurationValue(row = {}, keys = []) {
    for (const key of keys) {
      const raw = row?.[key];
      const num = Number(raw);
      if (Number.isFinite(num)) return num;
      if (raw === 0) return 0;
    }
    return null;
  }

  function normalizeTimingSaveRows(programId, rows = []) {
    const normalized = [];
    let elapsedRuntime = 0;
    (Array.isArray(rows) ? rows : []).forEach((row, index) => {
      const sanitized = sanitizeTimingRow({ ...row, program_id: programId });
      const actSeconds = timingDurationValue(sanitized, ['act_seconds', 'program_segment_length_seconds', 'segment_seconds']);
      const breakSeconds = timingDurationValue(sanitized, ['break_seconds', 'pledge_break_seconds', 'break_length_seconds']);
      const localCutInSeconds = timingDurationValue(sanitized, ['local_cutin_seconds', 'local_cutin', 'local_cutin_length_seconds']);
      const segmentNumber = Number(utils.firstNonEmpty(sanitized.segment_number, sanitized.slot_number, index + 1));
      sanitized.segment_number = Number.isFinite(segmentNumber) && segmentNumber > 0 ? segmentNumber : (index + 1);
      sanitized.slot_number = sanitized.segment_number;
      sanitized.act_seconds = Number.isFinite(actSeconds) ? actSeconds : null;
      sanitized.break_seconds = Number.isFinite(breakSeconds) ? breakSeconds : null;
      sanitized.local_cutin_seconds = Number.isFinite(localCutInSeconds) ? localCutInSeconds : null;
      delete sanitized.program_segment_length_seconds;
      delete sanitized.segment_seconds;
      delete sanitized.pledge_break_seconds;
      delete sanitized.break_length_seconds;
      delete sanitized.local_cutin;
      delete sanitized.local_cutin_length_seconds;
      delete sanitized.slot_number;
      delete sanitized.act_offset_seconds;
      sanitized.break_offset_seconds = elapsedRuntime + (Number.isFinite(actSeconds) ? actSeconds : 0);
      elapsedRuntime = sanitized.break_offset_seconds + (Number.isFinite(breakSeconds) ? breakSeconds : 0);
      if (!timingRowHasMeaningfulContent(sanitized)) return;
      normalized.push(sanitized);
    });
    return normalized.sort((a, b) => Number(a.segment_number || 0) - Number(b.segment_number || 0));
  }

  function alignWantedTimingRowsWithCurrentRows(wanted = [], currentRows = []) {
    const bySegment = new Map();
    (Array.isArray(currentRows) ? currentRows : []).forEach((row, index) => {
      const segmentNumber = Number(utils.firstNonEmpty(row?.segment_number, row?.slot_number, index + 1));
      if (!Number.isFinite(segmentNumber) || segmentNumber <= 0) return;
      if (!bySegment.has(segmentNumber)) bySegment.set(segmentNumber, []);
      bySegment.get(segmentNumber).push(row);
    });
    const usedIds = new Set();
    const aligned = (Array.isArray(wanted) ? wanted : []).map((row, index) => {
      const next = { ...row };
      const currentId = utils.firstNonEmpty(next.id, next.timing_id, next.segment_id);
      if (!utils.isBlank(currentId)) {
        usedIds.add(String(currentId));
        return next;
      }
      const segmentNumber = Number(utils.firstNonEmpty(next.segment_number, next.slot_number, index + 1));
      const candidates = bySegment.get(segmentNumber) || [];
      const match = candidates.find((candidate) => {
        const candidateId = utils.firstNonEmpty(candidate?.id, candidate?.timing_id, candidate?.segment_id);
        return !utils.isBlank(candidateId) && !usedIds.has(String(candidateId));
      }) || null;
      if (match) {
        const matchId = utils.firstNonEmpty(match.id, match.timing_id, match.segment_id);
        if (!utils.isBlank(matchId)) {
          next.id = matchId;
          usedIds.add(String(matchId));
        }
        if (utils.isBlank(next.program_id) && !utils.isBlank(match?.program_id)) next.program_id = match.program_id;
        if (utils.isBlank(next.pledge_program_id) && !utils.isBlank(match?.pledge_program_id)) next.pledge_program_id = match.pledge_program_id;
      }
      return next;
    });
    return { aligned, usedIds };
  }

  async function persistTimingRow(row = {}) {
    let payload = { ...row };
    let safety = 0;
    while (safety < 12) {
      safety += 1;
      let response;
      if (payload.id) {
        const updatePayload = { ...payload };
        delete updatePayload.id;
        if (utils.isBlank(updatePayload.source_row_number)) delete updatePayload.source_row_number;
        if (utils.isBlank(updatePayload.slot_number) && !utils.isBlank(updatePayload.segment_number)) updatePayload.slot_number = updatePayload.segment_number;
        response = await state.client.from(constants.TIMING_TABLE).update(updatePayload).eq('id', payload.id);
      } else {
        const baseInsertPayload = { ...payload };
        delete baseInsertPayload.id;

        const attempts = [];
        const queue = (attempt) => {
          const signature = JSON.stringify(Object.keys(attempt).sort().map((key) => [key, attempt[key]]));
          if (!attempts.some((item) => item.signature === signature)) attempts.push({ signature, attempt });
        };

        if (utils.isBlank(baseInsertPayload.source_row_number)) delete baseInsertPayload.source_row_number;
        if (utils.isBlank(baseInsertPayload.slot_number) && !utils.isBlank(baseInsertPayload.segment_number)) baseInsertPayload.slot_number = baseInsertPayload.segment_number;
        queue(baseInsertPayload);
        if (!Object.prototype.hasOwnProperty.call(baseInsertPayload, 'source_row_number')) {
          queue({ ...baseInsertPayload, source_row_number: buildManualSourceRowNumber() });
        }

        let handled = false;
        while (attempts.length) {
          const { attempt } = attempts.shift();
          response = await state.client.from(constants.TIMING_TABLE).insert(attempt);
          if (!response.error) return response;

          const message = String(response.error?.message || response.error || '');
          const missingColumn = extractMissingColumnName(message);
          if (missingColumn && Object.prototype.hasOwnProperty.call(attempt, missingColumn)) {
            queue(omitKeys(attempt, [missingColumn]));
            handled = true;
            continue;
          }
          if (/null value in column ["']source_row_number["'].*not-null constraint/i.test(message) && !Object.prototype.hasOwnProperty.call(attempt, 'source_row_number')) {
            queue({ ...attempt, source_row_number: buildManualSourceRowNumber() });
            handled = true;
            continue;
          }
          if (/source_row_number/i.test(message) && /duplicate key value|unique constraint/i.test(message)) {
            queue({ ...attempt, source_row_number: buildManualSourceRowNumber() });
            handled = true;
            continue;
          }
          if (/source_row_number/i.test(message) && Object.prototype.hasOwnProperty.call(attempt, 'source_row_number') && utils.isBlank(attempt.source_row_number)) {
            queue({ ...omitKeys(attempt, ['source_row_number']), source_row_number: buildManualSourceRowNumber() });
            handled = true;
            continue;
          }
          if (/null value in column ["']slot_number["'].*not-null constraint/i.test(message) && utils.isBlank(attempt.slot_number) && !utils.isBlank(attempt.segment_number)) {
            queue({ ...attempt, slot_number: attempt.segment_number });
            handled = true;
            continue;
          }
          return response;
        }
        if (handled) continue;
      }
      if (!response.error) return response;
      const missingColumn = extractMissingColumnName(response.error?.message || response.error);
      if (missingColumn && Object.prototype.hasOwnProperty.call(payload, missingColumn)) {
        payload = omitKeys(payload, [missingColumn]);
        continue;
      }
      if (/null value in column ["']source_row_number["'].*not-null constraint/i.test(String(response.error?.message || response.error || ''))) {
        payload = { ...payload, source_row_number: buildManualSourceRowNumber() };
        continue;
      }
      if (/null value in column ["']slot_number["'].*not-null constraint/i.test(String(response.error?.message || response.error || '')) && utils.isBlank(payload.slot_number) && !utils.isBlank(payload.segment_number)) {
        payload = { ...payload, slot_number: payload.segment_number };
        continue;
      }
      return response;
    }
    return { error: new Error('Timing row save failed after retrying source_row_number handling.') };
  }

  async function saveTimingRows(programId, rows = []) {
    const wanted = normalizeTimingSaveRows(programId, rows).filter((row) => Object.keys(row).length);
    const currentResp = await fetchManyByContext(constants.TIMING_TABLE, { programId }, ['segment_number', 'slot_number'], true, { allowIdField: false });
    const currentRows = Array.isArray(currentResp?.data) ? currentResp.data : [];
    const currentIds = new Set(currentRows.map((row) => String(row.id || '')).filter(Boolean));
    const { aligned: wantedRows, usedIds } = alignWantedTimingRowsWithCurrentRows(wanted, currentRows);
    const wantedIds = new Set(wantedRows.map((row) => String(row.id || '')).filter(Boolean));
    const idsToDelete = [...currentIds].filter((id) => !usedIds.has(id) && !wantedIds.has(id));
    for (const id of idsToDelete) {
      const delResp = await state.client.from(constants.TIMING_TABLE).delete().eq('id', id);
      if (delResp.error) return delResp;
    }
    for (const row of wantedRows) {
      const response = await persistTimingRow(row);
      if (response?.error) return response;
    }
    return { error: null };
  }

  function buildManualSourceRowNumber() {
    const base = Number(Date.now() % 2147483000);
    const noise = Math.floor(Math.random() * 997);
    return -1 * ((base + noise) % 2147483000 || 1);
  }

  function attemptSignature(payload = {}) {
    return JSON.stringify(Object.keys(payload).sort().map((key) => [key, payload[key]]));
  }

  function omitKeys(payload = {}, keys = []) {
    const next = { ...payload };
    keys.forEach((key) => { delete next[key]; });
    return next;
  }

  async function createProgram(payload) {
    const hasSourceRowNumber = Object.prototype.hasOwnProperty.call(payload, 'source_row_number');
    const hasWorkspaceKey = Object.prototype.hasOwnProperty.call(payload, 'workspace_key');
    const attempts = [];
    const queued = new Set();

    const pushAttempt = (attempt, priority = false) => {
      const signature = attemptSignature(attempt);
      if (queued.has(signature)) return;
      queued.add(signature);
      if (priority) attempts.unshift(attempt);
      else attempts.push(attempt);
    };

    pushAttempt({ ...payload });
    if (!hasSourceRowNumber) pushAttempt({ ...payload, source_row_number: buildManualSourceRowNumber() });
    if (!hasWorkspaceKey) pushAttempt({ ...payload, workspace_key: 'default' });
    if (!hasSourceRowNumber && !hasWorkspaceKey) pushAttempt({ ...payload, workspace_key: 'default', source_row_number: buildManualSourceRowNumber() });

    let lastResponse = null;
    while (attempts.length) {
      const attempt = attempts.shift();
      const response = await state.client.from(constants.BASE_TABLE).insert(attempt).select('*').single();
      lastResponse = response;
      if (!response.error) return response;
      const message = String(response.error?.message || '');
      const missingColumn = extractMissingColumnName(message);

      if (missingColumn && Object.prototype.hasOwnProperty.call(attempt, missingColumn)) {
        pushAttempt(omitKeys(attempt, [missingColumn]), true);
        continue;
      }
      if (/workspace_key/i.test(message) && !Object.prototype.hasOwnProperty.call(attempt, 'workspace_key')) continue;
      if (/source_row_number/i.test(message) && !Object.prototype.hasOwnProperty.call(attempt, 'source_row_number')) continue;
      if (/source_row_number/i.test(message) && /duplicate key value|unique constraint/i.test(message) && Object.prototype.hasOwnProperty.call(attempt, 'source_row_number')) {
        pushAttempt({ ...attempt, source_row_number: buildManualSourceRowNumber() }, true);
        continue;
      }
      return response;
    }
    return lastResponse || state.client.from(constants.BASE_TABLE).insert(payload).select('*').single();
  }


  async function probeScheduleStore() {
    try {
      const { error } = await state.client
        .from(constants.SCHEDULES_TABLE)
        .select('id', { head: true, count: 'exact' });
      if (error) throw error;
      state.scheduleStoreMode = 'remote';
      state.scheduleStoreReady = true;
      state.scheduleSyncMessage = 'Fundraisers sync through Supabase.';
      return true;
    } catch (error) {
      state.scheduleStoreMode = 'local';
      state.scheduleStoreReady = false;
      state.scheduleSyncMessage = `Fundraisers are local only until ${constants.SCHEDULES_TABLE} exists.`;
      return false;
    }
  }

  async function fetchSchedulesRemote() {
    const { data, error } = await state.client
      .from(constants.SCHEDULES_TABLE)
      .select('*')
      .order('start_date', { ascending: true })
      .order('title', { ascending: true });
    if (error) throw error;
    return (data || []).map((row) => ({
      id: row.id,
      title: row.title || '',
      startDate: row.start_date || '',
      endDate: row.end_date || '',
      dayStartHour: Number(row.day_start_hour ?? constants.DEFAULT_DAY_START_HOUR),
      dayEndHour: Number(row.day_end_hour ?? constants.DEFAULT_DAY_END_HOUR),
      dayStartMinutes: Number(row.schedule_data?.dayStartMinutes ?? (Number(row.day_start_hour ?? constants.DEFAULT_DAY_START_HOUR) * 60) ?? constants.DEFAULT_DAY_START_MINUTES),
      dayEndMinutes: Number(row.schedule_data?.dayEndMinutes ?? (Number(row.day_end_hour ?? constants.DEFAULT_DAY_END_HOUR) * 60) ?? constants.DEFAULT_DAY_END_MINUTES),
      createdAt: row.created_at || '',
      updatedAt: row.updated_at || '',
      placements: Array.isArray(row.schedule_data?.placements) ? row.schedule_data.placements : [],
      fundraisingWindows: Array.isArray(row.schedule_data?.fundraisingWindows)
        ? row.schedule_data.fundraisingWindows
        : (Array.isArray(row.schedule_data?.fundraising_windows) ? row.schedule_data.fundraising_windows : []),
      slotNotes: row.schedule_data?.slotNotes || {},
      onlineDollars: Number(row.schedule_data?.onlineDollars || 0) || 0,
      mailDollars: Number(row.schedule_data?.mailDollars || 0) || 0,
      goalDollars: Number(row.schedule_data?.goalDollars || row.schedule_data?.goal || 0) || 0,
      meta: {...(row.schedule_data?.meta || {}),...(row.schedule_data?.mailTracked!=null?{mailTracked:row.schedule_data.mailTracked}:{}),...(row.schedule_data?.onlineTracked!=null?{onlineTracked:row.schedule_data.onlineTracked}:{})}
    }));
  }

  async function upsertScheduleRemote(schedule, financialEdit = null) {
    const payload = {
      id: schedule.id,
      title: schedule.title,
      start_date: schedule.startDate,
      end_date: schedule.endDate,
      day_start_hour: Math.floor((schedule.dayStartMinutes ?? (Number(schedule.dayStartHour || constants.DEFAULT_DAY_START_HOUR) * 60)) / 60),
      day_end_hour: Math.floor((schedule.dayEndMinutes ?? (Number(schedule.dayEndHour || constants.DEFAULT_DAY_END_HOUR) * 60)) / 60),
      schedule_data: {
        placements: schedule.placements || [],
        fundraisingWindows: Array.isArray(schedule.fundraisingWindows)
          ? schedule.fundraisingWindows
          : (Array.isArray(schedule.fundraising_windows) ? schedule.fundraising_windows : []),
        slotNotes: schedule.slotNotes || {},
        dayStartMinutes: schedule.dayStartMinutes ?? (Number(schedule.dayStartHour || constants.DEFAULT_DAY_START_HOUR) * 60),
        dayEndMinutes: schedule.dayEndMinutes ?? (Number(schedule.dayEndHour || constants.DEFAULT_DAY_END_HOUR) * 60),
        onlineDollars: Number(schedule.onlineDollars || 0) || 0,
        mailDollars: Number(schedule.mailDollars || 0) || 0,
        goalDollars: Number(schedule.goalDollars || 0) || 0,
        meta: schedule.meta || {},
        ...(financialEdit?{financialEdit}: {})
      },
      updated_at: new Date().toISOString()
    };
    const query=financialEdit
      ? state.client.from(constants.SCHEDULES_TABLE).update(payload).eq('id',schedule.id)
      : state.client.from(constants.SCHEDULES_TABLE).upsert(payload);
    const { data, error } = await query.select('schedule_data,updated_at').single();
    if (error) throw error;
    if (!data?.schedule_data) throw Error('Fundraiser save could not be verified.');
    return data;
  }

  async function deleteScheduleRemote(scheduleId) {
    const { error } = await state.client.from(constants.SCHEDULES_TABLE).delete().eq('id', scheduleId);
    if (error) throw error;
    return true;
  }


  async function fetchExistingImportHashes(hashes = []) {
    const wanted = [...new Set((Array.isArray(hashes) ? hashes : []).map((value) => String(value || '').trim()).filter(Boolean))];
    if (!wanted.length) return new Set();
    const found = new Set();
    const chunkSize = 250;
    for (let index = 0; index < wanted.length; index += chunkSize) {
      const chunk = wanted.slice(index, index + chunkSize);
      const { data, error } = await state.client
        .from(constants.AIRINGS_TABLE)
        .select('row_hash')
        .in('row_hash', chunk);
      if (error) throw error;
      (data || []).forEach((row) => { if (row?.row_hash) found.add(String(row.row_hash)); });
    }
    return found;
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

  function importedAiringIdentity(row = {}) {
    const sourceCode = importedSourceIdentityCode(row);
    const sourceCodeKey = typeof utils.nolaCodeKey === 'function'
      ? utils.nolaCodeKey(sourceCode)
      : utils.normalizeLookupKey(sourceCode).replace(/\s+/g, '');
    if (sourceCodeKey) return `source_code:${sourceCodeKey}`;
    const importedTitle = utils.normalizeLookupKey(row.imported_program_title || row.program_title || row.title || row.name || '');
    return importedTitle ? `source_title:${importedTitle}` : '';
  }

  function importNaturalKey(row = {}) {
    const identity = importedAiringIdentity(row);
    return [
      utils.normalizeLookupKey(row.station || ''),
      identity,
      utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '',
      utils.normalizeText(row.air_time)
    ].join('|').toLowerCase();
  }

  function validatedImportedDateKey(yearValue, monthValue, dayValue) {
    const year = Number(yearValue);
    const month = Number(monthValue);
    const day = Number(dayValue);
    if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return '';
    const key = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const date = new Date(`${key}T12:00:00Z`);
    if (Number.isNaN(date.getTime())) return '';
    if (date.getUTCFullYear() !== year || (date.getUTCMonth() + 1) !== month || date.getUTCDate() !== day) return '';
    return key;
  }

  function importedReportCoverageEnd(row = {}) {
    const direct = utils.normalizeText(row.drive_end_date || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(direct)) return direct;

    const text = [row.fundraiser_label, row.source_file_name]
      .map((value) => utils.normalizeText(value))
      .filter(Boolean)
      .join(' ');
    if (!text) return '';

    const found = [];
    for (const match of text.matchAll(/\b(20\d{2})[-_]?([01]\d)[-_]?([0-3]\d)\b/g)) {
      const key = validatedImportedDateKey(match[1], match[2], match[3]);
      if (key) found.push(key);
    }
    for (const match of text.matchAll(/\b([01]\d)([0-3]\d)(\d{2})\b/g)) {
      const key = validatedImportedDateKey(`20${match[3]}`, match[1], match[2]);
      if (key) found.push(key);
    }
    for (const match of text.matchAll(/\b([01]\d)([0-3]\d)(20\d{2})\b/g)) {
      const key = validatedImportedDateKey(match[3], match[1], match[2]);
      if (key) found.push(key);
    }
    return found.sort().slice(-1)[0] || '';
  }

  function importedAiringTimestamp(row = {}) {
    const values = [row.updated_at, row.imported_at, row.created_at];
    for (const value of values) {
      const stamp = Date.parse(value || '');
      if (Number.isFinite(stamp)) return stamp;
    }
    return 0;
  }

  function importedSnapshotKey(row = {}) {
    const sourceName = utils.normalizeText(row.source_file_name || '');
    const sourceKey = utils.normalizeText(row.source_file_key || '');
    const batch = utils.normalizeText(row.import_batch_id || '');
    const range = `${utils.normalizeText(row.drive_start_date || '').slice(0, 10)}|${utils.normalizeText(row.drive_end_date || '').slice(0, 10)}`;
    if (sourceName) return `source-name:${sourceName}|range:${range}`;
    if (sourceKey) return `source-key:${sourceKey}|range:${range}`;
    if (batch) return `batch:${batch}|range:${range}`;
    return `row:${utils.normalizeText(row.row_hash || row.id || importedAiringTimestamp(row))}`;
  }

  function aggregateImportedSnapshot(entries = []) {
    const unique = [];
    const seen = new Set();
    for (const entry of entries) {
      const row = entry.row || {};
      const key = utils.normalizeText(row.row_hash || row.id || `index:${entry.index}`);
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
      const value = unique.map((entry) => entry.row?.[field]).find((candidate) => utils.normalizeText(candidate || ''));
      if (value != null && utils.normalizeText(value || '')) merged[field] = value;
    }
    merged.__source_row_count = unique.length;
    return merged;
  }

  function canonicalizeImportedAirings(rows = []) {
    const naturalGroups = new Map();
    const chosen = [];

    (Array.isArray(rows) ? rows : []).forEach((row, index) => {
      const identity = importedAiringIdentity(row);
      const dateKey = utils.normalizeText(row.air_date) || utils.dateKeyFromDate(row.aired_at) || '';
      const timeKey = utils.normalizeText(row.air_time);
      const naturalKey = identity && dateKey && timeKey ? importNaturalKey(row) : '';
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

  async function fetchExistingImportedNaturalKeyRows(rows = []) {
    const wanted = new Set((Array.isArray(rows) ? rows : []).map((row) => importNaturalKey(row)).filter(Boolean));
    if (!wanted.size) return new Map();
    const existingRows = await fetchAllRows(constants.AIRINGS_TABLE);
    const found = new Map();
    (existingRows || []).forEach((row) => {
      const key = importNaturalKey(row);
      if (key && wanted.has(key) && !found.has(key)) found.set(key, row);
    });
    return found;
  }

  async function updateImportedAiringById(rowId, row = {}) {
    const id = String(rowId || '').trim();
    if (!id) return { error: new Error('Missing imported airing row id.') };
    let next = sanitizeImportRow(row);
    let safety = 0;
    while (safety < 12) {
      safety += 1;
      const response = await state.client.from(constants.AIRINGS_TABLE).update(next).eq('id', id);
      if (!response.error) return response;
      const missingColumn = extractMissingColumnName(response.error);
      if (missingColumn && Object.prototype.hasOwnProperty.call(next, missingColumn)) {
        const clone = { ...next };
        delete clone[missingColumn];
        next = clone;
        continue;
      }
      return response;
    }
    return { error: new Error('Could not update imported airing row with current schema.') };
  }

  async function fetchImportedAirings() {
    const rows = await fetchAllRows(constants.AIRINGS_TABLE);
    return canonicalizeImportedAirings(rows);
  }

  async function fetchImportedMatchMemoryRows() {
    const pageSize = 1000;
    let from = 0;
    const rows = [];
    try {
      while (true) {
        const { data, error } = await state.client
          .from(constants.AIRINGS_TABLE)
          .select('*')
          .eq('match_method', 'manual_library')
          .range(from, from + pageSize - 1);
        if (error) throw error;
        const chunk = data || [];
        rows.push(...chunk);
        if (chunk.length < pageSize) break;
        from += pageSize;
      }
      return rows;
    } catch (error) {
      console.warn('Filtered import match-memory query failed; falling back to the imported airing history.', error);
      const allRows = await fetchAllRows(constants.AIRINGS_TABLE);
      return (allRows || []).filter((row) => String(row?.match_method || '').trim().toLowerCase() === 'manual_library');
    }
  }

  // Explicit per-airing report-only disposition; never a title-wide alias.
  function reportOnlyEvidenceKey(row={}) {
    return JSON.stringify([importNaturalKey(row),utils.normalizeLookupKey(row.imported_program_title||row.title||''),Number(row.dollars??row.contribution_amount??0),Number(row.pledge_count||0),Number(row.program_minutes||0)]);
  }
  async function fetchApprovedReportOnlyRows() {
    const rows=await fetchAllRows(constants.AIRINGS_TABLE);
    return rows.filter(row=>row.match_method==='approved_unlinked'&&!row.program_id&&!row.pledge_program_id&&!row.manual_match_program_id);
  }
  async function fetchUnlinkedImportedAirings() {
    const rows = await fetchAllRows(constants.AIRINGS_TABLE);
    return (rows || []).filter((row) => {
      const hasProgram = String(row?.program_id || row?.pledge_program_id || '').trim();
      const isNonSpecific = utils.isNonSpecificRow(row);
      return !hasProgram && !isNonSpecific && row.match_method!=='approved_unlinked';
    });
  }

  async function updateImportedAiringByHash(rowHash, payload = {}) {
    if (!rowHash) return { error: new Error('Missing row hash.') };
    let next = sanitizeImportRow(payload);
    let safety = 0;
    while (safety < 10) {
      safety += 1;
      const response = await state.client.from(constants.AIRINGS_TABLE).update(next).eq('row_hash', rowHash);
      if (!response.error) return response;
      const missingColumn = extractMissingColumnName(response.error);
      if (missingColumn && Object.prototype.hasOwnProperty.call(next, missingColumn)) {
        const clone = { ...next };
        delete clone[missingColumn];
        next = clone;
        continue;
      }
      return response;
    }
    return { error: new Error('Could not update imported airing row with current schema.') };
  }

  async function assertImportedAiringsDeletable(rowHashes=[]) {
    const hashes=new Set(rowHashes.map(h=>String(h||'')).filter(Boolean));
    if(!hashes.size)return;
    const schedules=await fetchSchedulesRemote();
    const linked=schedules.flatMap(s=>(s.placements||[]).filter(p=>hashes.has(String(p.sourceAiringHash||p.source_airing_hash||''))).map(p=>({title:p.programTitle||p.title||'Scheduled program',date:p.dateKey,schedule:s.title})));
    if(linked.length)throw Error('Cannot delete an imported result attached to '+linked[0].title+' ('+linked[0].date+', '+linked[0].schedule+'). Correct its match or reconcile its calendar attachment instead.');
  }
  async function deleteImportedAiringByHash(rowHash) {
    if (!rowHash) return { error: new Error('Missing row hash.') };
    try {
      await assertImportedAiringsDeletable([rowHash]);
      const {data:source,error}=await state.client.from(constants.AIRINGS_TABLE).select('id,row_hash,updated_at,dollars,pledge_count').eq('row_hash',rowHash).maybeSingle();
      if(error)throw error;
      if(!source)throw Error('Source result no longer exists. Refresh and review.');
      // Deleting financial evidence is different from correcting its attribution.
      if(Number(source.dollars||0)!==0||Number(source.pledge_count||0)!==0)throw Error('Cannot delete a nonzero financial result here. Correct the match or retain it as report-only instead.');
      let q=state.client.from(constants.AIRINGS_TABLE).delete().eq('id',source.id).eq('row_hash',rowHash);
      q=source.updated_at==null?q.is('updated_at',null):q.eq('updated_at',source.updated_at);
      const result=await q.select('id');
      if(!result.error&&result.data?.length!==1)return {error:Error('The source changed or could not be deleted. Refresh and review.')};
      return result;
    }catch(error){return {error};}
  }

  async function fetchPerformanceInputs() {
    const warnings = [];
    let airingRows = [];
    try {
      airingRows = await fetchImportedAirings();
    } catch (error) {
      warnings.push(`Airings read warning: ${error.message || error}`);
    }
    return { driveRows: [], airingRows, warnings };
  }


  async function probeImportTables() {
    const checks = [constants.AIRINGS_TABLE, constants.DRIVE_RESULTS_TABLE];
    const results = [];
    for (const tableName of checks) {
      try {
        const { error, count } = await state.client
          .from(tableName)
          .select('*', { head: true, count: 'exact' });
        results.push({
          tableName,
          readable: !error,
          writable: tableName === constants.AIRINGS_TABLE,
          count: Number.isFinite(count) ? count : 0,
          error: error?.message || ''
        });
      } catch (error) {
        results.push({
          tableName,
          readable: false,
          writable: tableName === constants.AIRINGS_TABLE,
          count: 0,
          error: error?.message || String(error)
        });
      }
    }
    return results;
  }

  function sanitizeImportRow(row = {}) {
    const uiOnlyKeys = new Set([
      'pending_persist_match_rule',
      'pending_manual_match_program_id',
      'pending_manual_match_label',
      'manual_match_label',
      'imported_nola_code',
      'source_report_code',
      'imported_report_code'
    ]);
    return Object.fromEntries(
      Object.entries(row)
        .filter(([key]) => !uiOnlyKeys.has(key))
        .map(([key, value]) => [key, value === undefined ? null : value])
    );
  }

  function extractMissingColumnName(errorLike) {
    const message = String(errorLike?.message || errorLike || '');
    const patterns = [
      /Could not find the '([^']+)' column/i,
      /column\s+"?([a-zA-Z0-9_]+)"?\s+does not exist/i,
      /schema cache.*'([^']+)' column/i
    ];
    for (const pattern of patterns) {
      const match = message.match(pattern);
      if (match?.[1]) return match[1];
    }
    return '';
  }

  function omitColumnFromRows(rows = [], columnName = '') {
    if (!columnName) return rows;
    return rows.map((row) => {
      if (!(columnName in row)) return row;
      const clone = { ...row };
      delete clone[columnName];
      return clone;
    });
  }

  async function writeImportChunk(tableName, rows) {
    if (!rows.length) return { written: 0, mode: 'skip' };
    let payload = rows.map((row) => sanitizeImportRow(row));
    let omittedColumns = [];
    let safety = 0;

    while (safety < 12) {
      safety += 1;
      let response = await state.client.from(tableName).upsert(payload, { onConflict: 'row_hash' });
      if (!response.error) return { written: payload.length, mode: omittedColumns.length ? `upsert-pruned:${omittedColumns.join(',')}` : 'upsert' };

      const missingColumn = extractMissingColumnName(response.error);
      if (missingColumn) {
        payload = omitColumnFromRows(payload, missingColumn);
        if (!omittedColumns.includes(missingColumn)) omittedColumns.push(missingColumn);
        continue;
      }

      const message = response.error?.message || '';
      if (/ON CONFLICT|constraint|row_hash|column .* does not exist|schema cache/i.test(message)) {
        response = await state.client.from(tableName).insert(payload);
        if (!response.error) return { written: payload.length, mode: omittedColumns.length ? `insert-pruned:${omittedColumns.join(',')}` : 'insert' };
        const insertMissingColumn = extractMissingColumnName(response.error);
        if (insertMissingColumn) {
          payload = omitColumnFromRows(payload, insertMissingColumn);
          if (!omittedColumns.includes(insertMissingColumn)) omittedColumns.push(insertMissingColumn);
          continue;
        }
      }
      throw response.error || new Error(`Import failed for ${tableName}.`);
    }
    throw new Error(`Import failed for ${tableName}: incompatible schema columns (${omittedColumns.join(', ') || 'unknown'}).`);
  }

  async function importNormalizedRows({ airingsRows = [], driveRows = [] } = {}) {
    const summary = {
      airings: { attempted: airingsRows.length, written: 0, skippedDuplicates: 0, mode: 'skip' },
      driveResults: { attempted: 0, written: 0, mode: 'derived' }
    };

    const existingHashes = await fetchExistingImportHashes(airingsRows.map((row) => row?.row_hash));
    const existingNaturalKeyRows = await fetchExistingImportedNaturalKeyRows(airingsRows);
    const freshRows = [];
    const updateRows = [];

    (airingsRows || []).forEach((row) => {
      const rowHash = String(row?.row_hash || '');
      const naturalKey = importNaturalKey(row);
      const existing = naturalKey ? existingNaturalKeyRows.get(naturalKey) : null;
      const explicitDecision=row.match_method==='approved_unlinked'||row.match_method==='manual_library';
      const explicitlyChanged=explicitDecision&&existing&&(existing.match_method!==row.match_method||String(existing.manual_match_program_id||existing.program_id||existing.pledge_program_id||'')!==String(row.manual_match_program_id||row.program_id||row.pledge_program_id||'')||reportOnlyEvidenceKey(existing)!==reportOnlyEvidenceKey(row));
      if (rowHash && existingHashes.has(rowHash) && !explicitlyChanged) return;
      if (existing?.id) {
        updateRows.push({ id: existing.id, row, existing });
        return;
      }
      freshRows.push(row);
    });

    summary.airings.skippedDuplicates = Math.max(0, airingsRows.length - freshRows.length - updateRows.length);
    summary.airings.updatedDuplicates = updateRows.length;

    for (const entry of updateRows) {
      // The natural airing identity is stable across corrected fundraiser boundaries.
      // Preserve the existing row_hash so saved schedule placements do not lose their source link.
      const updateRow = { ...entry.row };
      delete updateRow.row_hash;
      // A later cumulative report can revise the financial values, but must
      // not silently undo a reviewed identity for the same source airing.
      const reviewed=entry.existing||{};
      if (reviewed.match_method==='approved_unlinked' && !reviewed.program_id && !reviewed.pledge_program_id && !reviewed.manual_match_program_id && entry.row.match_method!=='manual_library' && reportOnlyEvidenceKey(reviewed)===reportOnlyEvidenceKey(entry.row)) {
        Object.assign(updateRow,{program_id:null,pledge_program_id:null,manual_match_program_id:null,matched_library_title:null,nola_code:null,match_method:'approved_unlinked',match_reason:reviewed.match_reason,title:reviewed.title,program_title:reviewed.program_title,is_manual_match:false,title_mismatch_flag:false});
      } else if (!['approved_unlinked','manual_library'].includes(String(entry.row.match_method||'')) && ['manual_library','schedule_verified','manual_unlinked'].includes(String(reviewed.match_method||''))
          && utils.normalizeLookupKey(reviewed.imported_program_title||'')===utils.normalizeLookupKey(entry.row.imported_program_title||'')) {
        for (const field of ['program_id','pledge_program_id','manual_match_program_id','title','program_title','matched_library_title','nola_code','match_method','match_reason','title_mismatch_flag','manual_match_label','is_manual_match','matched_at']) {
          if (Object.prototype.hasOwnProperty.call(reviewed,field)) updateRow[field]=reviewed[field];
        }
      }
      const response = await updateImportedAiringById(entry.id, updateRow);
      if (response.error) throw response.error;
      summary.airings.written += 1;
      summary.airings.mode = 'update-existing-natural-key';
    }

    if (!freshRows.length) {
      if (!updateRows.length) summary.airings.mode = 'duplicate-skip';
      return summary;
    }

    const chunkSize = 250;
    for (let index = 0; index < freshRows.length; index += chunkSize) {
      const result = await writeImportChunk(constants.AIRINGS_TABLE, freshRows.slice(index, index + chunkSize));
      summary.airings.written += result.written;
      summary.airings.mode = updateRows.length ? `${result.mode}+updates` : result.mode;
    }
    return summary;
  }

  App.data = {
    createClient,
    validateConfig,
    fetchAllRows,
    chooseLibrarySource,
    refreshRawRows,
    refreshAiringHistory,
    getProbeStatusMessage,
    fetchProgramDetail,
    fetchProgramDetailsBatch,
    resolveProgramSnapshot,
    resetDetailCaches,
    updateProgram,
    applyProgramUpdateLocally,
    deleteProgram,
    unarchiveProgram,
    saveTimingRows,
    mergeLibraryRows,
    buildFieldAudit,
    buildBaseIndexes,
    matchBaseRow,
    probeScheduleStore,
    refreshNonPledgeRows,
    fetchSchedulesRemote,
    upsertScheduleRemote,
    deleteScheduleRemote,
    fetchPerformanceInputs,
    fetchImportedAirings,
    canonicalizeImportedAirings,
    fetchImportedMatchMemoryRows,
    fetchUnlinkedImportedAirings,
    fetchApprovedReportOnlyRows,
    reportOnlyEvidenceKey,
    importNaturalKey,
    updateImportedAiringByHash,
    assertImportedAiringsDeletable,
    deleteImportedAiringByHash,
    probeImportTables,
    importNormalizedRows,
    createProgram
  };
})();
