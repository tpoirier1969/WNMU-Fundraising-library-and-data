(() => {
  const App = window.PledgeLib;
  const els = {
    authShell: document.getElementById('auth-shell'),
    authMessage: document.getElementById('auth-message'),
    loginGitHubButton: document.getElementById('login-github-button'),
    cancelLoginButton: document.getElementById('cancel-login-button'),
    configStatus: document.getElementById('config-status'),
    buildMeta: document.getElementById('build-meta'),
    roleChip: document.getElementById('role-chip'),
    versionFlag: document.getElementById('version-flag'),
    footerVersion: document.getElementById('footer-version'),
    loadingBanner: document.getElementById('loading-banner'),
    loadingTitle: document.getElementById('loading-title'),
    loadingDetail: document.getElementById('loading-detail'),
    updateBanner: document.getElementById('update-banner'),
    updateBannerText: document.getElementById('update-banner-text'),
    updateBannerVersionPill: document.getElementById('update-banner-version-pill'),
    updateRefreshButton: document.getElementById('update-refresh-button'),
    updateDismissButton: document.getElementById('update-dismiss-button'),
    workspaceButtons: [...document.querySelectorAll('[data-workspace-button]')],
    workspacePanes: [...document.querySelectorAll('[data-workspace-pane]')],
    homeDriveSummary: document.getElementById('home-drive-summary'),
    scaffoldLibraryCount: document.getElementById('scaffold-library-count'),
    scaffoldTopicGapCount: document.getElementById('scaffold-topic-gap-count'),
    scaffoldDistributorGapCount: document.getElementById('scaffold-distributor-gap-count'),
    searchFieldSelect: document.getElementById('search-field-select'),
    searchInput: document.getElementById('search-input'),
    topicFilter: document.getElementById('topic-filter'),
    secondaryTopicFilter: document.getElementById('secondary-topic-filter'),
    lengthFilter: document.getElementById('length-filter'),
    distributorFilter: document.getElementById('distributor-filter'),
    statusFilter: document.getElementById('status-filter'),
    airingFilter: document.getElementById('airing-filter'),
    sortFieldSelect: document.getElementById('sort-field-select'),
    sortDirectionButton: document.getElementById('sort-direction-button'),
    sortHeaderButtons: [...document.querySelectorAll('[data-sort-field]')],
    resetFiltersButton: document.getElementById('reset-filters-button'),
    refreshButton: document.getElementById('refresh-button'),
    adminButton: document.getElementById('admin-button'),
    logoutButton: document.getElementById('logout-button'),
    addProgramButton: document.getElementById('add-program-button'),
    analyzeCurrentListButton: document.getElementById('analyze-current-list-button'),
    libraryBody: document.getElementById('library-body'),
    resultSummary: document.getElementById('result-summary'),
    detailBackdrop: document.getElementById('detail-backdrop'),
    detailModal: document.getElementById('detail-modal'),
    detailCloseButton: document.getElementById('detail-close-button'),
    detailEditButton: document.getElementById('detail-edit-button'),
    detailDeleteButton: document.getElementById('detail-delete-button'),
    detailTitle: document.getElementById('detail-title'),
    detailSubtitle: document.getElementById('detail-subtitle'),
    detailNotice: document.getElementById('detail-notice'),
    detailEmpty: document.getElementById('detail-empty'),
    detailContent: document.getElementById('detail-content'),
    detailEditForm: document.getElementById('detail-edit-form'),
    detailSaveButton: document.getElementById('detail-save-button'),
    detailTimingEditor: document.getElementById('detail-timing-editor'),
    detailExtraFieldsEditor: document.getElementById('detail-extra-fields-editor'),
    detailAddTimingRowButton: document.getElementById('detail-add-timing-row-button'),
    detailFormHeading: document.getElementById('detail-form-heading'),
    detailCancelEditButton: document.getElementById('detail-cancel-edit-button'),
    overviewGrid: document.getElementById('overview-grid'),
    detailProgramMeta: document.getElementById('detail-program-meta'),
    detailProgramDescription: document.getElementById('detail-program-description'),
    timingList: document.getElementById('timing-list'),
    airingList: document.getElementById('airing-list'),
    premiumsList: document.getElementById('premiums-list'),
    detailPerformanceGraph: document.getElementById('detail-performance-graph'),
    detailGraphPill: document.getElementById('detail-graph-pill'),
    detailDaypartPerformance: document.getElementById('detail-daypart-performance'),
    detailDaypartPill: document.getElementById('detail-daypart-pill'),
    allFieldsList: document.getElementById('all-fields-list'),
    timingCountChip: document.getElementById('timing-count-chip'),
    airingCountChip: document.getElementById('airing-count-chip'),
    premiumCountChip: document.getElementById('premium-count-chip'),
    scheduleList: document.getElementById('schedule-list'),
    scheduleSummary: document.getElementById('schedule-summary'),
    scheduleDesktopSelect: document.getElementById('schedule-desktop-select'),
    scheduleMobileSummary: document.getElementById('schedule-mobile-summary'),
    scheduleMobileSelect: document.getElementById('schedule-mobile-select'),
    scheduleMobileNewButton: document.getElementById('schedule-mobile-new-button'),
    scheduleMobileDailyRundownButton: document.getElementById('schedule-mobile-daily-rundown-button'),
    scheduleMobilePrintCalendarButton: document.getElementById('schedule-mobile-print-calendar-button'),
    newScheduleButton: document.getElementById('new-schedule-button'),
    driveComparisonButton: document.getElementById('drive-comparison-button'),
    driveComparisonModal: document.getElementById('drive-comparison-modal'),
    driveComparisonBackdrop: document.getElementById('drive-comparison-backdrop'),
    driveComparisonCloseButton: document.getElementById('drive-comparison-close-button'),
    driveComparisonRefreshButton: document.getElementById('drive-comparison-refresh-button'),
    driveComparisonStartDate: document.getElementById('drive-comparison-start-date'),
    driveComparisonEndDate: document.getElementById('drive-comparison-end-date'),
    driveComparisonMode: document.getElementById('drive-comparison-mode'),
    driveComparisonQuarter: document.getElementById('drive-comparison-quarter'),
    driveComparisonChartView: document.getElementById('drive-comparison-chart-view'),
    driveComparisonQuarterWrap: document.getElementById('drive-comparison-quarter-wrap'),
    driveComparisonSummary: document.getElementById('drive-comparison-summary'),
    driveComparisonChart: document.getElementById('drive-comparison-chart'),
    driveComparisonTable: document.getElementById('drive-comparison-table'),
    scheduleEditor: document.getElementById('schedule-editor'),
    scheduleEmpty: document.getElementById('schedule-empty'),
    scheduleForm: document.getElementById('schedule-form'),
    fundraiserTitleInput: document.getElementById('fundraiser-title-input'),
    fundraiserStartInput: document.getElementById('fundraiser-start-input'),
    fundraiserEndInput: document.getElementById('fundraiser-end-input'),
    fundraiserOnlineInput: document.getElementById('fundraiser-online-input'),
    fundraiserMailInput: document.getElementById('fundraiser-mail-input'),
    fundraiserGoalInput: document.getElementById('fundraiser-goal-input'),
    fundraiserBroadcastTotal: document.getElementById('fundraiser-broadcast-total'),
    fundraiserPledgesTotal: document.getElementById('fundraiser-pledges-total'),
    fundraiserImportTotal: document.getElementById('fundraiser-import-total'),
    fundraiserImportDifference: document.getElementById('fundraiser-import-difference'),
    fundraiserNonSpecificTotal: document.getElementById('fundraiser-non-specific-total'),
    fundraiserGrandTotal: document.getElementById('fundraiser-grand-total'),
    fundraiserGoalDifference: document.getElementById('fundraiser-goal-difference'),
    fundraiserBroadcastDiagnostic: document.getElementById('fundraiser-broadcast-diagnostic'),
    scheduleGenerateButton: document.getElementById('schedule-generate-button'),
    scheduleBuildFromImportsButton: document.getElementById('schedule-build-from-imports-button'),
    scheduleRebuildFromImportsButton: document.getElementById('schedule-rebuild-from-imports-button'),
    scheduleFundraiserGraphButton: document.getElementById('schedule-fundraiser-graph-button'),
    fundraiserGraphModal: document.getElementById('fundraiser-graph-modal'),
    fundraiserGraphBackdrop: document.getElementById('fundraiser-graph-backdrop'),
    fundraiserGraphCloseButton: document.getElementById('fundraiser-graph-close-button'),
    fundraiserGraphRefreshButton: document.getElementById('fundraiser-graph-refresh-button'),
    fundraiserGraphChartView: document.getElementById('fundraiser-graph-chart-view'),
    fundraiserGraphSummary: document.getElementById('fundraiser-graph-summary'),
    fundraiserGraphChart: document.getElementById('fundraiser-graph-chart'),
    fundraiserGraphTable: document.getElementById('fundraiser-graph-table'),
    scheduleUndoButton: document.getElementById('schedule-undo-button'),
    scheduleZoomOutButton: document.getElementById('schedule-zoom-out-button'),
    scheduleZoomInButton: document.getElementById('schedule-zoom-in-button'),
    scheduleZoomValue: document.getElementById('schedule-zoom-value'),
    scheduleStartEarlierButton: document.getElementById('schedule-start-earlier-button'),
    scheduleStartLaterButton: document.getElementById('schedule-start-later-button'),
    scheduleEndEarlierButton: document.getElementById('schedule-end-earlier-button'),
    scheduleEndLaterButton: document.getElementById('schedule-end-later-button'),
    scheduleWindowLabel: document.getElementById('schedule-window-label'),
    scheduleSameFundraiserComparison: document.getElementById('schedule-same-fundraiser-comparison'),
    scheduleGrid: document.getElementById('schedule-grid'),
    scheduleProgramPicker: document.getElementById('schedule-program-picker'),
    scheduleSlotLabel: document.getElementById('schedule-slot-label'),
    scheduleProgramSearch: document.getElementById('schedule-program-search'),
    scheduleProgramTopicSelect: document.getElementById('schedule-program-topic-select'),
    scheduleModalWarning: document.getElementById('schedule-modal-warning'),
    scheduleSlotRescue: document.getElementById('schedule-slot-rescue'),
    schedulePlaceholderControls: document.getElementById('schedule-placeholder-controls'),
    scheduleProgramResults: document.getElementById('schedule-program-results'),
    scheduleSelectedPreview: document.getElementById('schedule-selected-preview'),
    scheduleBreakModeSelect: document.getElementById('schedule-break-mode-select'),
    scheduleManualResultPanel: document.getElementById('schedule-manual-result-panel'),
    scheduleManualResultStatus: document.getElementById('schedule-manual-result-status'),
    scheduleManualResultDollars: document.getElementById('schedule-manual-result-dollars'),
    scheduleManualResultPledges: document.getElementById('schedule-manual-result-pledges'),
    scheduleManualResultSaveButton: document.getElementById('schedule-manual-result-save-button'),
    scheduleManualResultClearButton: document.getElementById('schedule-manual-result-clear-button'),
    scheduleFilterUnaired: document.getElementById('schedule-filter-unaired'),
    scheduleFilterRightsStartYear: document.getElementById('schedule-filter-rights-start-year'),
    scheduleFilterTopEarner: document.getElementById('schedule-filter-top-earner'),
    scheduleClearPlacementButton: document.getElementById('schedule-clear-placement-button'),
    scheduleCopyPlacementButton: document.getElementById('schedule-copy-placement-button'),
    schedulePastePlacementButton: document.getElementById('schedule-paste-placement-button'),
    scheduleAssignmentNote: document.getElementById('schedule-assignment-note'),
    scheduleProgramDetails: document.getElementById('schedule-program-details'),
    scheduleExportButton: document.getElementById('schedule-export-button'),
    scheduleDailyRundownButton: document.getElementById('schedule-daily-rundown-button'),
    schedulePrintCalendarButton: document.getElementById('schedule-print-calendar-button'),
    scheduleProgramBackdrop: document.getElementById('schedule-program-backdrop'),
    scheduleProgramModal: document.getElementById('schedule-program-modal'),
    scheduleProgramCloseButton: document.getElementById('schedule-program-close-button'),
    importStatus: document.getElementById('import-status'),
    importResultBanner: document.getElementById('import-result-banner'),
    importStatusPill: document.getElementById('import-status-pill'),
    importTargetSelect: document.getElementById('import-target-select'),
    importDropZone: document.getElementById('import-drop-zone'),
    importFileInput: document.getElementById('import-file-input'),
    importRefreshButton: document.getElementById('import-refresh-button'),
    importClearButton: document.getElementById('import-clear-button'),
    importExportAiringsButton: document.getElementById('import-export-airings-button'),
    importExportDriveButton: document.getElementById('import-export-drive-button'),
    importSupabaseButton: document.getElementById('import-supabase-button'),
    importBuildScheduleButton: document.getElementById('import-build-schedule-button'),
    importSummaryGrid: document.getElementById('import-summary-grid'),
    importTableStatus: document.getElementById('import-table-status'),
    importTablePill: document.getElementById('import-table-pill'),
    importWarningList: document.getElementById('import-warning-list'),
    importFilePill: document.getElementById('import-file-pill'),
    importFileBody: document.getElementById('import-file-body'),
    importAccountingPill: document.getElementById('import-accounting-pill'),
    importAccountingSummaryBody: document.getElementById('import-accounting-summary-body'),
    importAccountingBody: document.getElementById('import-accounting-body'),
    importAiringsPill: document.getElementById('import-airings-pill'),
    importAiringsBody: document.getElementById('import-airings-body'),
    importDrivePill: document.getElementById('import-drive-pill'),
    importDriveBody: document.getElementById('import-drive-body'),
    importUnmatchedPill: document.getElementById('import-unmatched-pill'),
    importUnmatchedBody: document.getElementById('import-unmatched-body'),
    importRefreshLibraryButton: document.getElementById('import-refresh-library-button'),
    importApplyAllButton: document.getElementById('import-apply-all-button'),
    importExistingUnlinkedPill: document.getElementById('import-existing-unlinked-pill'),
    importExistingUnlinkedBody: document.getElementById('import-existing-unlinked-body'),
    importRefreshQuarantineButton: document.getElementById('import-refresh-quarantine-button'),
    importQuarantineFilter: document.getElementById('import-quarantine-filter'),
    importQuarantinePreview: document.getElementById('import-quarantine-preview'),
    importSuspectPill: document.getElementById('import-suspect-pill'),
    importRefreshSuspectButton: document.getElementById('import-refresh-suspect-button'),
    importSuspectFilter: document.getElementById('import-suspect-filter'),
    importSuspectBody: document.getElementById('import-suspect-body'),
    importSuspectPreview: document.getElementById('import-suspect-preview'),
    performanceStatus: document.getElementById('performance-status'),
    performanceCriterionSelect: document.getElementById('performance-criterion-select'),
    performanceMetricSelect: document.getElementById('performance-metric-select'),
    performanceChartTypeSelect: document.getElementById('performance-chart-type-select'),
    performanceTopnSelect: document.getElementById('performance-topn-select'),
    performanceFilterInput: document.getElementById('performance-filter-input'),
    performanceStartDate: document.getElementById('performance-start-date'),
    performanceEndDate: document.getElementById('performance-end-date'),
    performanceUseAllDates: document.getElementById('performance-use-all-dates'),
    performanceIncludeExpired: document.getElementById('performance-include-expired'),
    performanceCurrentRightsOnly: document.getElementById('performance-current-rights-only'),
    performanceMonthSelect: document.getElementById('performance-month-select'),
    performanceDaySetSelect: document.getElementById('performance-day-set-select'),
    performanceDaypartScopeSelect: document.getElementById('performance-daypart-scope-select'),
    performanceTopicSelect: document.getElementById('performance-topic-select'),
    performanceSecondaryTopicSelect: document.getElementById('performance-secondary-topic-select'),
    performanceQuickFilterPill: document.getElementById('performance-quick-filter-pill'),
    performanceRefreshButton: document.getElementById('performance-refresh-button'),
    performanceExportButton: document.getElementById('performance-export-button'),
    performanceStatGrid: document.getElementById('performance-stat-grid'),
    performanceCriteriaBar: document.getElementById('performance-criteria-bar'),
    performanceExplainBody: document.getElementById('performance-explain-body'),
    performanceChartTitle: document.getElementById('performance-chart-title'),
    performanceChartPill: document.getElementById('performance-chart-pill'),
    performanceChart: document.getElementById('performance-chart'),
    performanceSlotDrillPill: document.getElementById('performance-slot-drill-pill'),
    performanceSlotDrilldown: document.getElementById('performance-slot-drilldown'),
    performanceTableGroupHeader: document.getElementById('performance-table-group-header'),
    performanceTableMetricHeader: document.getElementById('performance-table-metric-header'),
    performanceTableConfidenceHeader: document.getElementById('performance-table-confidence-header'),
    performanceTablePill: document.getElementById('performance-table-pill'),
    performanceTableBody: document.getElementById('performance-table-body'),
    performanceIntelligencePill: document.getElementById('performance-intelligence-pill'),
    performanceIntelligence: document.getElementById('performance-intelligence'),
    performanceSlotFitAccuracyPill: document.getElementById('performance-slot-fit-accuracy-pill'),
    performanceSlotFitAccuracy: document.getElementById('performance-slot-fit-accuracy'),
    performanceSlotCompareA: document.getElementById('performance-slot-compare-a'),
    performanceSlotCompareB: document.getElementById('performance-slot-compare-b'),
    performanceSlotCompareControls: document.getElementById('performance-slot-compare-controls'),
    performanceNotesPill: document.getElementById('performance-notes-pill'),
    performanceSourceNotes: document.getElementById('performance-source-notes')
  };

  function setNotice(text, type = '') {
    if (!els.configStatus) return;
    const diagnostic = !type && /^(Loaded\s+[\d,]+\s+(?:active titles|source rows)|Connected\. Probing|Checking configuration)/i.test(String(text || ''));
    const systemStatus = document.getElementById('data-system-status');
    if (systemStatus && diagnostic) systemStatus.textContent = text;
    els.configStatus.textContent = diagnostic ? '' : text;
    els.configStatus.className = 'status-line';
    if (diagnostic || !text) els.configStatus.classList.add('hidden');
    if (type) els.configStatus.classList.add(type);
  }

  function setBuildMeta(text = '') {
    if (!els.buildMeta) return;
    els.buildMeta.textContent = text;
    els.buildMeta.classList.toggle('hidden', !text);
  }

  function setDetailNotice(text, type = '') {
    if (!text) {
      els.detailNotice.className = 'notice-strip hidden';
      els.detailNotice.textContent = '';
      return;
    }
    els.detailNotice.textContent = text;
    els.detailNotice.className = 'notice-strip';
    if (type) els.detailNotice.classList.add(type);
  }

  function setLoading(active, title = '', detail = '') {
    if (!els.loadingBanner) return;
    els.loadingBanner.classList.toggle('hidden', !active);
    if (els.loadingTitle) els.loadingTitle.textContent = title || 'Loading…';
    if (els.loadingDetail) els.loadingDetail.textContent = detail || '';
  }

  function setUpdateBanner(text = '', { visible = false, remoteVersion = '', localVersion = '' } = {}) {
    if (!els.updateBanner) return;
    const hasText = Boolean(visible && text);
    if (els.updateBannerText) els.updateBannerText.textContent = text || '';
    if (els.updateBannerVersionPill) {
      const remote = String(remoteVersion || '').trim().replace(/^v/i, '');
      const local = String(localVersion || '').trim().replace(/^v/i, '');
      if (remote) {
        const pillText = local ? `Live ${local} → New ${remote}` : `New ${remote}`;
        els.updateBannerVersionPill.textContent = pillText;
        els.updateBannerVersionPill.classList.toggle('hidden', !hasText);
      } else {
        els.updateBannerVersionPill.textContent = '';
        els.updateBannerVersionPill.classList.add('hidden');
      }
    }
    els.updateBanner.classList.toggle('hidden', !hasText);
  }

  function renderSelectOptions(select, values, currentValue, placeholder) {
    if (!select) return;
    const escapeHtml = App.utils.escapeHtml;
    const options = [`<option value="">${escapeHtml(placeholder)}</option>`];
    values.forEach((entry) => {
      const value = entry && typeof entry === 'object' ? String(entry.value ?? '') : String(entry ?? '');
      const label = entry && typeof entry === 'object' ? String(entry.label ?? entry.value ?? '') : String(entry ?? '');
      const selected = currentValue === value ? 'selected' : '';
      options.push(`<option value="${escapeHtml(value)}" ${selected}>${escapeHtml(label)}</option>`);
    });
    select.innerHTML = options.join('');
  }

  App.dom = {
    els,
    setNotice,
    setBuildMeta,
    setDetailNotice,
    setLoading,
    setUpdateBanner,
    renderSelectOptions
  };
})();
