import {
  index,
  uniqueIndex,
  integer,
  real,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

export const prodApiKeys = sqliteTable(
  "prod_api_keys",
  {
    keyId: text("key_id").primaryKey(),
    keyHash: text("key_hash").notNull().unique(),
    tenantId: text("tenant_id").notNull(),
    actorId: text("actor_id").notNull(),
    rolesJson: text("roles_json").notNull(),
    revokedAt: integer("revoked_at"),
    expiresAt: integer("expires_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("idx_prod_api_keys_tenant").on(table.tenantId)],
);

export const prodUsageLedger = sqliteTable(
  "prod_usage_ledger",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    actorId: text("actor_id").notNull(),
    featureId: text("feature_id").notNull(),
    operation: text("operation").notNull(),
    units: integer("units").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    statusCode: integer("status_code").notNull(),
    entryHash: text("entry_hash").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_prod_usage_ledger_tenant_feature").on(
      table.tenantId,
      table.featureId,
    ),
  ],
);

function createFeatureStateTable(tableName: string, idxPrefix: string) {
  return sqliteTable(
    tableName,
    {
      id: text("id").primaryKey(),
      tenantId: text("tenant_id").notNull(),
      idempotencyKey: text("idempotency_key").notNull(),
      status: text("status").notNull(),
      payloadJson: text("payload_json").notNull(),
      auditChecksum: text("audit_checksum").notNull(),
      version: integer("version").notNull().default(1),
      deletedAt: integer("deleted_at"),
      createdAt: integer("created_at").notNull(),
      updatedAt: integer("updated_at").notNull(),
    },
    (table) => [
      unique(`uniq_${idxPrefix}_tenant_idem`).on(
        table.tenantId,
        table.idempotencyKey,
      ),
      index(`idx_${idxPrefix}_tenant_status`).on(table.tenantId, table.status),
    ],
  );
}

export const websiteBuilderCoreF01StateF01 = createFeatureStateTable(
  "website_builder_core_f01_state_f01",
  "wb_f01",
);

export const websiteBuilderCoreF02StateF02 = createFeatureStateTable(
  "website_builder_core_f02_state_f02",
  "wb_f02",
);

export const websiteBuilderCoreF03StateF03 = createFeatureStateTable(
  "website_builder_core_f03_state_f03",
  "wb_f03",
);

export const websiteBuilderCoreF04StateF04 = createFeatureStateTable(
  "website_builder_core_f04_state_f04",
  "wb_f04",
);

export const websiteBuilderCoreF05StateF05 = createFeatureStateTable(
  "website_builder_core_f05_state_f05",
  "wb_f05",
);

export const websiteBuilderCoreF06StateF06 = createFeatureStateTable(
  "website_builder_core_f06_state_f06",
  "wb_f06",
);

export const websiteBuilderCoreF07StateF07 = createFeatureStateTable(
  "website_builder_core_f07_state_f07",
  "wb_f07",
);

export const websiteBuilderCoreF08StateF08 = createFeatureStateTable(
  "website_builder_core_f08_state_f08",
  "wb_f08",
);

export const websiteBuilderReliabilityIncidentsF09 = createFeatureStateTable(
  "website_builder_reliability_incidents_f09",
  "wb_f09",
);

export const websiteBuilderAiRoutingTracesF10 = createFeatureStateTable(
  "website_builder_ai_routing_traces_f10",
  "wb_f10",
);

export const websiteBuilderF07DurableQueue = sqliteTable(
  "website_builder_f07_durable_queue",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deploymentId: text("deployment_id").notNull(),
    targetKey: text("target_key").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(3),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("idx_wb_f07_queue_tenant_status_due").on(
      table.tenantId,
      table.status,
      table.nextAttemptAt,
    ),
  ],
);

export const websiteBuilderF09RebacTuples = sqliteTable(
  "website_builder_f09_rebac_tuples",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    subject: text("subject").notNull(),
    relation: text("relation").notNull(),
    objectType: text("object_type").notNull(),
    objectId: text("object_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique("uniq_wb_f09_tuple").on(
      table.tenantId,
      table.subject,
      table.relation,
      table.objectType,
      table.objectId,
    ),
    index("idx_wb_f09_tuple_tenant_obj").on(
      table.tenantId,
      table.objectType,
      table.objectId,
    ),
  ],
);

export const websiteBuilderF09Outbox = sqliteTable(
  "website_builder_f09_outbox",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    eventType: text("event_type").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    receiptHash: text("receipt_hash"),
    dispatchedAt: integer("dispatched_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f09_outbox_tenant_status").on(table.tenantId, table.status),
  ],
);

export const websiteBuilderTelemetrySloWindowsF11 = createFeatureStateTable(
  "website_builder_telemetry_slo_windows_f11",
  "wb_f11",
);

export const websiteBuilderMcpToolInvocationsF12 = createFeatureStateTable(
  "website_builder_mcp_tool_invocations_f12",
  "wb_f12",
);

export const websiteBuilderCloudeventsOutboxF13 = createFeatureStateTable(
  "website_builder_cloudevents_outbox_f13",
  "wb_f13",
);

export const websiteBuilderSearchSyncCheckpointsF14 = createFeatureStateTable(
  "website_builder_search_sync_checkpoints_f14",
  "wb_f14",
);

export const websiteBuilderCiQualitySnapshotsF15 = createFeatureStateTable(
  "website_builder_ci_quality_snapshots_f15",
  "wb_f15",
);

export const websiteBuilderF13WorkflowOutbox = sqliteTable(
  "website_builder_f13_workflow_outbox",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    targetUrl: text("target_url").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    envelopeJson: text("envelope_json").notNull(),
    signatureHex: text("signature_hex").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(3),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    receiptHash: text("receipt_hash"),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("idx_wb_f13_outbox_tenant_status_due").on(
      table.tenantId,
      table.status,
      table.nextAttemptAt,
    ),
  ],
);

export const websiteBuilderF14SearchDocuments = sqliteTable(
  "website_builder_f14_search_documents",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    docId: text("doc_id").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    tokensJson: text("tokens_json").notNull(),
    embeddingJson: text("embedding_json").notNull(),
    metadataJson: text("metadata_json").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique("uniq_wb_f14_doc_tenant_docid").on(table.tenantId, table.docId),
    index("idx_wb_f14_doc_tenant").on(table.tenantId),
  ],
);

export const websiteBuilderApiKeyGrantsF16 = createFeatureStateTable(
  "website_builder_api_key_grants_f16",
  "wb_f16",
);

export const websiteBuilderStoragePartitionCatalogF17 = createFeatureStateTable(
  "website_builder_storage_partition_catalog_f17",
  "wb_f17",
);

export const websiteBuilderSecurityAuditLedgerF18 = createFeatureStateTable(
  "website_builder_security_audit_ledger_f18",
  "wb_f18",
);

export const websiteBuilderOnboardingProgressF19 = createFeatureStateTable(
  "website_builder_onboarding_progress_f19",
  "wb_f19",
);

export const websiteBuilderBillingEntitlementsF20 = createFeatureStateTable(
  "website_builder_billing_entitlements_f20",
  "wb_f20",
);

export const websiteBuilderF17BackupSnapshots = sqliteTable(
  "website_builder_f17_backup_snapshots",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    partitionName: text("partition_name").notNull(),
    shardIndex: integer("shard_index").notNull(),
    bucketRange: text("bucket_range").notNull(),
    storageUri: text("storage_uri").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    rowCount: integer("row_count").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f17_snap_tenant_part").on(
      table.tenantId,
      table.partitionName,
    ),
  ],
);

export const websiteBuilderF18VaultEnvelopes = sqliteTable(
  "website_builder_f18_vault_envelopes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    vaultKeyId: text("vault_key_id").notNull(),
    algorithm: text("algorithm").notNull(),
    ivBase64: text("iv_base64").notNull(),
    authTagBase64: text("auth_tag_base64").notNull(),
    ciphertextBase64: text("ciphertext_base64").notNull(),
    aadSha256: text("aad_sha256").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (table) => [
    index("idx_wb_f18_vault_tenant_key").on(table.tenantId, table.vaultKeyId),
  ],
);

export const websiteBuilderF20UsageMeters = sqliteTable(
  "website_builder_f20_usage_meters",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    metricName: text("metric_name").notNull(),
    windowKey: text("window_key").notNull(),
    quantity: integer("quantity").notNull(),
    unitPriceMicros: integer("unit_price_micros").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    recordedAt: integer("recorded_at").notNull(),
  },
  (table) => [
    unique("uniq_wb_f20_meter_idem").on(table.tenantId, table.idempotencyKey),
    index("idx_wb_f20_meter_tenant_window").on(
      table.tenantId,
      table.metricName,
      table.windowKey,
    ),
  ],
);

export const websiteBuilderPerfBenchmarkRunsF21 = createFeatureStateTable(
  "website_builder_perf_benchmark_runs_f21",
  "wb_f21",
);

export const websiteBuilderCollabCrdtSnapshotsF22 = createFeatureStateTable(
  "website_builder_collab_crdt_snapshots_f22",
  "wb_f22",
);

export const websiteBuilderReportSchedulesF23 = createFeatureStateTable(
  "website_builder_report_schedules_f23",
  "wb_f23",
);

export const websiteBuilderDocumentExportJobsF24 = createFeatureStateTable(
  "website_builder_document_export_jobs_f24",
  "wb_f24",
);

export const websiteBuilderExperimentAssignmentsF25 = createFeatureStateTable(
  "website_builder_experiment_assignments_f25",
  "wb_f25",
);

export const websiteBuilderF22CrdtDeltas = sqliteTable(
  "website_builder_f22_crdt_deltas",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    docId: text("doc_id").notNull(),
    clientId: text("client_id").notNull(),
    lamportClock: integer("lamport_clock").notNull(),
    vectorClockJson: text("vector_clock_json").notNull(),
    deltaJson: text("delta_json").notNull(),
    deltaSha256: text("delta_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f22_deltas_tenant_doc").on(
      table.tenantId,
      table.docId,
      table.lamportClock,
    ),
  ],
);

export const websiteBuilderF23EmbedTokens = sqliteTable(
  "website_builder_f23_embed_tokens",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    dashboardId: text("dashboard_id").notNull(),
    jti: text("jti").notNull(),
    subject: text("subject").notNull(),
    rlsFilterJson: text("rls_filter_json").notNull(),
    tokenSha256: text("token_sha256").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique("uniq_wb_f23_embed_jti").on(table.tenantId, table.jti),
    index("idx_wb_f23_embed_tenant_dash").on(table.tenantId, table.dashboardId),
  ],
);

export const websiteBuilderF24PdfArtifacts = sqliteTable(
  "website_builder_f24_pdf_artifacts",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    jobId: text("job_id").notNull(),
    title: text("title").notNull(),
    pageCount: integer("page_count").notNull(),
    byteSize: integer("byte_size").notNull(),
    pdfSha256: text("pdf_sha256").notNull(),
    deterministic: integer("deterministic").notNull().default(1),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f24_pdf_tenant_job").on(table.tenantId, table.jobId),
  ],
);

export const websiteBuilderF25FlagExposures = sqliteTable(
  "website_builder_f25_flag_exposures",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    flagKey: text("flag_key").notNull(),
    subjectKey: text("subject_key").notNull(),
    variant: text("variant").notNull(),
    bucket: integer("bucket").notNull(),
    ruleMatched: text("rule_matched").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    recordedAt: integer("recorded_at").notNull(),
  },
  (table) => [
    unique("uniq_wb_f25_exp_idem").on(table.tenantId, table.idempotencyKey),
    index("idx_wb_f25_exp_tenant_flag").on(table.tenantId, table.flagKey),
  ],
);

export const websiteBuilderCommsDeliveryLogF26 = createFeatureStateTable(
  "website_builder_comms_delivery_log_f26",
  "wb_f26",
);

export const websiteBuilderEnterpriseScimSyncF27 = createFeatureStateTable(
  "website_builder_enterprise_scim_sync_f27",
  "wb_f27",
);

export const websiteBuilderGraphSyncEntitiesF28 = createFeatureStateTable(
  "website_builder_graph_sync_entities_f28",
  "wb_f28",
);

export const websiteBuilderAudioMediaSessionsF29 = createFeatureStateTable(
  "website_builder_audio_media_sessions_f29",
  "wb_f29",
);

export const websiteBuilderOcrExtractionJobsF30 = createFeatureStateTable(
  "website_builder_ocr_extraction_jobs_f30",
  "wb_f30",
);

export const websiteBuilderF27AuditChain = sqliteTable(
  "website_builder_f27_audit_chain",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    seqNum: integer("seq_num").notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    resource: text("resource").notNull(),
    prevHash: text("prev_hash").notNull(),
    entryHash: text("entry_hash").notNull(),
    payloadJson: text("payload_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique("uniq_wb_f27_audit_seq").on(table.tenantId, table.seqNum),
    index("idx_wb_f27_audit_tenant_seq").on(table.tenantId, table.seqNum),
  ],
);

export const websiteBuilderF28GraphEdges = sqliteTable(
  "website_builder_f28_graph_edges",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    sourceEntity: text("source_entity").notNull(),
    relation: text("relation").notNull(),
    targetEntity: text("target_entity").notNull(),
    weight: real("weight").notNull().default(1.0),
    metadataJson: text("metadata_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f28_edges_tenant_src").on(table.tenantId, table.sourceEntity),
    index("idx_wb_f28_edges_tenant_tgt").on(table.tenantId, table.targetEntity),
  ],
);

export const websiteBuilderF29VoiceChunks = sqliteTable(
  "website_builder_f29_voice_chunks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    sessionId: text("session_id").notNull(),
    seqNum: integer("seq_num").notNull(),
    codec: text("codec").notNull(),
    sampleRate: integer("sample_rate").notNull(),
    durationMs: integer("duration_ms").notNull(),
    chunkSha256: text("chunk_sha256").notNull(),
    byteSize: integer("byte_size").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f29_chunks_tenant_sess").on(
      table.tenantId,
      table.sessionId,
      table.seqNum,
    ),
  ],
);

export const websiteBuilderF30OcrPages = sqliteTable(
  "website_builder_f30_ocr_pages",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    jobId: text("job_id").notNull(),
    pageNum: integer("page_num").notNull(),
    engineUsed: text("engine_used").notNull(),
    confidenceBps: integer("confidence_bps").notNull(),
    markdownText: text("markdown_text").notNull(),
    boxesJson: text("boxes_json").notNull(),
    pageSha256: text("page_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f30_pages_tenant_job").on(
      table.tenantId,
      table.jobId,
      table.pageNum,
    ),
  ],
);

// --- Batch 7 (R36-F31..R36-F35) ---

export const websiteBuilderDeploymentReleaseMetaF31 = sqliteTable(
  "website_builder_deployment_release_meta_f31",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f31_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f31_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderInstalledExtensionsF32 = sqliteTable(
  "website_builder_installed_extensions_f32",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f32_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f32_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderI18nOverrideBundlesF33 = sqliteTable(
  "website_builder_i18n_override_bundles_f33",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f33_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f33_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderMobileSyncCursorsF34 = sqliteTable(
  "website_builder_mobile_sync_cursors_f34",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f34_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f34_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderAutonomousAgentRunsF35 = sqliteTable(
  "website_builder_autonomous_agent_runs_f35",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f35_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f35_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF32PluginInvocations = sqliteTable(
  "website_builder_f32_plugin_invocations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    hookName: text("hook_name").notNull(),
    capabilityUsed: text("capability_used").notNull(),
    durationMs: integer("duration_ms").notNull(),
    status: text("status").notNull(),
    outputSha256: text("output_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f32_inv_tenant_plugin").on(
      table.tenantId,
      table.pluginId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF33LocaleEntries = sqliteTable(
  "website_builder_f33_locale_entries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    bundleId: text("bundle_id").notNull(),
    locale: text("locale").notNull(),
    messageKey: text("message_key").notNull(),
    messageValue: text("message_value").notNull(),
    direction: text("direction").notNull(),
    complianceTag: text("compliance_tag"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uniq_wb_f33_entries_key").on(
      table.tenantId,
      table.bundleId,
      table.locale,
      table.messageKey,
    ),
    index("idx_wb_f33_entries_tenant_bundle_loc").on(
      table.tenantId,
      table.bundleId,
      table.locale,
    ),
  ],
);

export const websiteBuilderF34OfflineMutations = sqliteTable(
  "website_builder_f34_offline_mutations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    cursorId: text("cursor_id").notNull(),
    clientSeq: integer("client_seq").notNull(),
    operation: text("operation").notNull(),
    entityPath: text("entity_path").notNull(),
    payloadJson: text("payload_json").notNull(),
    syncStatus: text("sync_status").notNull(),
    checksumSha256: text("checksum_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f34_mut_tenant_cursor").on(
      table.tenantId,
      table.cursorId,
      table.clientSeq,
    ),
  ],
);

export const websiteBuilderF35AgentSteps = sqliteTable(
  "website_builder_f35_agent_steps",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    runId: text("run_id").notNull(),
    stepNum: integer("step_num").notNull(),
    phase: text("phase").notNull(),
    actionName: text("action_name").notNull(),
    observationJson: text("observation_json").notNull(),
    rewardBps: integer("reward_bps").notNull(),
    durationMs: integer("duration_ms").notNull(),
    stepSha256: text("step_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("uniq_wb_f35_steps_run_num").on(
      table.tenantId,
      table.runId,
      table.stepNum,
    ),
    index("idx_wb_f35_steps_tenant_run").on(
      table.tenantId,
      table.runId,
      table.stepNum,
    ),
  ],
);

// --- Batch 8 (R36-F36..R36-F40) ---

export const websiteBuilderRegionalShardDirectoryF36 = sqliteTable(
  "website_builder_regional_shard_directory_f36",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f36_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f36_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderEcosystemFederationLinksF37 = sqliteTable(
  "website_builder_ecosystem_federation_links_f37",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f37_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f37_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderWebWorkspaceSessionsF38 = sqliteTable(
  "website_builder_web_workspace_sessions_f38",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f38_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f38_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderDesktopSyncStateF39 = sqliteTable(
  "website_builder_desktop_sync_state_f39",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f39_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f39_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderPlatformIntegrationBindingsF40 = sqliteTable(
  "website_builder_platform_integration_bindings_f40",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("uniq_wb_f40_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f40_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF36ReplicationEvents = sqliteTable(
  "website_builder_f36_replication_events",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    shardId: text("shard_id").notNull(),
    sourceRegion: text("source_region").notNull(),
    targetRegion: text("target_region").notNull(),
    lagMs: integer("lag_ms").notNull(),
    status: text("status").notNull(),
    payloadSha256: text("payload_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f36_rep_tenant_shard").on(
      table.tenantId,
      table.shardId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF37FederationGrants = sqliteTable(
  "website_builder_f37_federation_grants",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    linkId: text("link_id").notNull(),
    peerOrgId: text("peer_org_id").notNull(),
    capability: text("capability").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    grantSha256: text("grant_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f37_grants_tenant_link").on(table.tenantId, table.linkId),
  ],
);

export const websiteBuilderF39DesktopConflicts = sqliteTable(
  "website_builder_f39_desktop_conflicts",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    entityPath: text("entity_path").notNull(),
    localSeq: integer("local_seq").notNull(),
    remoteSeq: integer("remote_seq").notNull(),
    resolution: text("resolution").notNull(),
    diffSha256: text("diff_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f39_conf_tenant_dev").on(table.tenantId, table.deviceId),
  ],
);

export const websiteBuilderF40PlatformEvents = sqliteTable(
  "website_builder_f40_platform_events",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    bindingId: text("binding_id").notNull(),
    targetRepo: text("target_repo").notNull(),
    eventType: text("event_type").notNull(),
    hopMs: integer("hop_ms").notNull(),
    degraded: integer("degraded").notNull().default(0),
    eventSha256: text("event_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f40_ev_tenant_bind").on(
      table.tenantId,
      table.bindingId,
      table.createdAt,
    ),
  ],
);

// --- Batch 9 (R36-F41..R36-F45): Issue #3 Next-Generation Features ---

export const websiteBuilderLocalWorkspaceEngineF41 = sqliteTable(
  "website_builder_local_workspace_engine_f41",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f41_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f41_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderHybridSandboxRunnerF42 = sqliteTable(
  "website_builder_hybrid_sandbox_runner_f42",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f42_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f42_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderOfflineOpenWeightAppgenF43 = sqliteTable(
  "website_builder_offline_open_weight_appgen_f43",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f43_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f43_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderContextBudgetCostPredictorF44 = sqliteTable(
  "website_builder_context_budget_cost_predictor_f44",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f44_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f44_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderAstSurgicalPatcherF45 = sqliteTable(
  "website_builder_ast_surgical_patcher_f45",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f45_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f45_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF41WorkspaceEntries = sqliteTable(
  "website_builder_f41_workspace_entries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    relativePath: text("relative_path").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    contentSha256: text("content_sha256").notNull(),
    permissionScope: text("permission_scope").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f41_ent_tenant_ws").on(
      table.tenantId,
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF42SandboxRuns = sqliteTable(
  "website_builder_f42_sandbox_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    sandboxId: text("sandbox_id").notNull(),
    runtime: text("runtime").notNull(),
    fallbackUsed: integer("fallback_used").notNull().default(0),
    startupMs: integer("startup_ms").notNull(),
    exitCode: integer("exit_code").notNull(),
    logSha256: text("log_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f42_run_tenant_sb").on(
      table.tenantId,
      table.sandboxId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF43GenerationRuns = sqliteTable(
  "website_builder_f43_generation_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    profileId: text("profile_id").notNull(),
    modelId: text("model_id").notNull(),
    promptSha256: text("prompt_sha256").notNull(),
    outputSha256: text("output_sha256").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    schemaValid: integer("schema_valid").notNull().default(1),
    egressBlocked: integer("egress_blocked").notNull().default(1),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f43_gen_tenant_prof").on(
      table.tenantId,
      table.profileId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF44CostEstimates = sqliteTable(
  "website_builder_f44_cost_estimates",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    budgetId: text("budget_id").notNull(),
    modelId: text("model_id").notNull(),
    estimatedTokens: integer("estimated_tokens").notNull(),
    actualTokens: integer("actual_tokens").notNull(),
    estimatedCostUsd: text("estimated_cost_usd").notNull(),
    actualCostUsd: text("actual_cost_usd").notNull(),
    driftPct: text("drift_pct").notNull(),
    estimateSha256: text("estimate_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f44_est_tenant_bud").on(
      table.tenantId,
      table.budgetId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF45PatchOperations = sqliteTable(
  "website_builder_f45_patch_operations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    patcherId: text("patcher_id").notNull(),
    filePath: text("file_path").notNull(),
    matchTier: text("match_tier").notNull(),
    originalTokens: integer("original_tokens").notNull(),
    patchedTokens: integer("patched_tokens").notNull(),
    reductionPct: text("reduction_pct").notNull(),
    diffSha256: text("diff_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f45_op_tenant_pat").on(
      table.tenantId,
      table.patcherId,
      table.createdAt,
    ),
  ],
);

// Batch 10 (R36-F46..R36-F50) Feature & Relational Tables

export const websiteBuilderSmartRepoMapPrunerF46 = sqliteTable(
  "website_builder_smart_repo_map_pruner_f46",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f46_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f46_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderGitCheckpointTimetravelF47 = sqliteTable(
  "website_builder_git_checkpoint_timetravel_f47",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f47_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f47_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderSpeculativeUiRacingF48 = sqliteTable(
  "website_builder_speculative_ui_racing_f48",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f48_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f48_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderPgliteSchemaMigratorF49 = sqliteTable(
  "website_builder_pglite_schema_migrator_f49",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f49_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f49_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderAuthRbacStripeScaffoldF50 = sqliteTable(
  "website_builder_auth_rbac_stripe_scaffold_f50",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f50_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f50_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF46ContextPacks = sqliteTable(
  "website_builder_f46_context_packs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    repoMapId: text("repo_map_id").notNull(),
    queryText: text("query_text").notNull(),
    totalFiles: integer("total_files").notNull(),
    selectedFiles: integer("selected_files").notNull(),
    tokenBudget: integer("token_budget").notNull(),
    usedTokens: integer("used_tokens").notNull(),
    fallbackUsed: integer("fallback_used").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    packSha256: text("pack_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f46_pack_tenant_map").on(
      table.tenantId,
      table.repoMapId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF47CheckpointSnapshots = sqliteTable(
  "website_builder_f47_checkpoint_snapshots",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    timelineId: text("timeline_id").notNull(),
    parentSnapshotId: text("parent_snapshot_id"),
    shadowRef: text("shadow_ref").notNull(),
    label: text("label").notNull(),
    fileCount: integer("file_count").notNull(),
    rawBytes: integer("raw_bytes").notNull(),
    deltaBytes: integer("delta_bytes").notNull(),
    treeSha256: text("tree_sha256").notNull(),
    restoreLatencyMs: integer("restore_latency_ms").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f47_snap_tenant_tl").on(
      table.tenantId,
      table.timelineId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF48VariantRaces = sqliteTable(
  "website_builder_f48_variant_races",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    racerId: text("racer_id").notNull(),
    promptSha256: text("prompt_sha256").notNull(),
    variantCount: integer("variant_count").notNull(),
    winnerModel: text("winner_model").notNull(),
    winnerScore: integer("winner_score").notNull(),
    draftModeUsed: integer("draft_mode_used").notNull().default(1),
    latencyMs: integer("latency_ms").notNull(),
    raceSha256: text("race_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f48_race_tenant_racer").on(
      table.tenantId,
      table.racerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF49SchemaMigrations = sqliteTable(
  "website_builder_f49_schema_migrations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    designerId: text("designer_id").notNull(),
    migrationName: text("migration_name").notNull(),
    destructiveBlocked: integer("destructive_blocked").notNull().default(0),
    backupDumpSha256: text("backup_dump_sha256").notNull(),
    sqlSha256: text("sql_sha256").notNull(),
    applied: integer("applied").notNull().default(1),
    latencyMs: integer("latency_ms").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f49_mig_tenant_des").on(
      table.tenantId,
      table.designerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF50ScaffoldRuns = sqliteTable(
  "website_builder_f50_scaffold_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    packId: text("pack_id").notNull(),
    authProvider: text("auth_provider").notNull(),
    billingProvider: text("billing_provider").notNull(),
    filesGenerated: integer("files_generated").notNull(),
    owaspChecksPassed: integer("owasp_checks_passed").notNull(),
    webhookVerified: integer("webhook_verified").notNull().default(1),
    latencyMs: integer("latency_ms").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f50_run_tenant_pack").on(
      table.tenantId,
      table.packId,
      table.createdAt,
    ),
  ],
);

// Batch 11 (R36-F51..R36-F55) Feature & Relational Tables

export const websiteBuilderApiWebhookDebuggerF51 = sqliteTable(
  "website_builder_api_webhook_debugger_f51",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f51_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f51_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderEnvSecretVaultGuardF52 = sqliteTable(
  "website_builder_env_secret_vault_guard_f52",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f52_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f52_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderMcpConnectorWizardF53 = sqliteTable(
  "website_builder_mcp_connector_wizard_f53",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f53_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f53_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderWebstudioIslandBridgeF54 = sqliteTable(
  "website_builder_webstudio_island_bridge_f54",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f54_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f54_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderVisualDomInspectorF55 = sqliteTable(
  "website_builder_visual_dom_inspector_f55",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f55_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f55_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF51TraceEvents = sqliteTable(
  "website_builder_f51_trace_events",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    debuggerId: text("debugger_id").notNull(),
    method: text("method").notNull(),
    routePath: text("route_path").notNull(),
    statusCode: integer("status_code").notNull(),
    secretsMasked: integer("secrets_masked").notNull().default(0),
    autofixSuggested: integer("autofix_suggested").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    traceSha256: text("trace_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f51_trace_tenant_dbg").on(
      table.tenantId,
      table.debuggerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF52SecretScans = sqliteTable(
  "website_builder_f52_secret_scans",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    vaultId: text("vault_id").notNull(),
    filesScanned: integer("files_scanned").notNull(),
    leaksDetected: integer("leaks_detected").notNull().default(0),
    missingEnvKeys: integer("missing_env_keys").notNull().default(0),
    blocked: integer("blocked").notNull().default(0),
    scanSha256: text("scan_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f52_scan_tenant_vlt").on(
      table.tenantId,
      table.vaultId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF53ConnectorHooks = sqliteTable(
  "website_builder_f53_connector_hooks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    wizardId: text("wizard_id").notNull(),
    provider: text("provider").notNull(),
    proxyWrapped: integer("proxy_wrapped").notNull().default(0),
    operationsCount: integer("operations_count").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    hookSha256: text("hook_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f53_hook_tenant_wiz").on(
      table.tenantId,
      table.wizardId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF54IslandSyncs = sqliteTable(
  "website_builder_f54_island_syncs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    bridgeId: text("bridge_id").notNull(),
    componentName: text("component_name").notNull(),
    direction: text("direction").notNull(),
    propParityPct: integer("prop_parity_pct").notNull(),
    scopedLayerApplied: integer("scoped_layer_applied").notNull().default(1),
    manifestSha256: text("manifest_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f54_sync_tenant_br").on(
      table.tenantId,
      table.bridgeId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF55StyleOverrides = sqliteTable(
  "website_builder_f55_style_overrides",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    inspectorId: text("inspector_id").notNull(),
    filePath: text("file_path").notNull(),
    elementSelector: text("element_selector").notNull(),
    llmTokensUsed: integer("llm_tokens_used").notNull().default(0),
    classesPatched: integer("classes_patched").notNull(),
    patchSha256: text("patch_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f55_ovr_tenant_ins").on(
      table.tenantId,
      table.inspectorId,
      table.createdAt,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Batch 12 (R36-F56..R36-F60) Primary Feature State Tables
// ---------------------------------------------------------------------------

export const websiteBuilderBrandAssetSlotF56 = sqliteTable(
  "website_builder_brand_asset_slot_f56",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f56_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f56_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderDesignSystemLockF57 = sqliteTable(
  "website_builder_design_system_lock_f57",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f57_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f57_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderBuildAutoHealerF58 = sqliteTable(
  "website_builder_build_auto_healer_f58",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f58_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f58_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderPlaywrightGuardF59 = sqliteTable(
  "website_builder_playwright_guard_f59",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f59_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f59_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderWcagAuditorF60 = sqliteTable(
  "website_builder_wcag_auditor_f60",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f60_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f60_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF56AssetRenders = sqliteTable(
  "website_builder_f56_asset_renders",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    slotId: text("slot_id").notNull(),
    assetKind: text("asset_kind").notNull(),
    provider: text("provider").notNull(),
    brokenUrlsCount: integer("broken_urls_count").notNull().default(0),
    degradedFallback: integer("degraded_fallback").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    assetSha256: text("asset_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f56_render_tenant_slot").on(
      table.tenantId,
      table.slotId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF57TokenAudits = sqliteTable(
  "website_builder_f57_token_audits",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    kitId: text("kit_id").notNull(),
    kitPreset: text("kit_preset").notNull(),
    componentReusePct: integer("component_reuse_pct").notNull(),
    hallucinatedPropsCount: integer("hallucinated_props_count")
      .notNull()
      .default(0),
    dtcgViolationsCount: integer("dtcg_violations_count").notNull().default(0),
    passed: integer("passed").notNull().default(1),
    auditSha256: text("audit_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f57_audit_tenant_kit").on(
      table.tenantId,
      table.kitId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF58HealRuns = sqliteTable(
  "website_builder_f58_heal_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    healerId: text("healer_id").notNull(),
    diagnosticSource: text("diagnostic_source").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    errorsDetected: integer("errors_detected").notNull(),
    errorsFixed: integer("errors_fixed").notNull(),
    rolledBack: integer("rolled_back").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    healSha256: text("heal_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f58_heal_tenant_hlr").on(
      table.tenantId,
      table.healerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF59E2eRuns = sqliteTable(
  "website_builder_f59_e2e_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    guardId: text("guard_id").notNull(),
    mode: text("mode").notNull(),
    routesTested: integer("routes_tested").notNull(),
    consoleErrorsCaught: integer("console_errors_caught").notNull().default(0),
    network5xxCaught: integer("network_5xx_caught").notNull().default(0),
    passed: integer("passed").notNull().default(1),
    latencyMs: integer("latency_ms").notNull(),
    runSha256: text("run_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f59_e2e_tenant_grd").on(
      table.tenantId,
      table.guardId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF60WcagAudits = sqliteTable(
  "website_builder_f60_wcag_audits",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    auditorId: text("auditor_id").notNull(),
    viewportWidth: integer("viewport_width").notNull(),
    contrastFailures: integer("contrast_failures").notNull().default(0),
    ariaViolations: integer("aria_violations").notNull().default(0),
    horizontalOverflowPx: integer("horizontal_overflow_px")
      .notNull()
      .default(0),
    wcagLevel: text("wcag_level").notNull(),
    passed: integer("passed").notNull().default(1),
    auditSha256: text("audit_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f60_wcag_tenant_aud").on(
      table.tenantId,
      table.auditorId,
      table.createdAt,
    ),
  ],
);

// --- Batch 13 (R36-F61..R36-F65) ---

export const websiteBuilderSeedGeneratorF61 = createFeatureStateTable(
  "website_builder_seed_generator_f61",
  "idx_wb_f61_tenant_status",
);

export const websiteBuilderPrdPlannerF62 = createFeatureStateTable(
  "website_builder_prd_planner_f62",
  "idx_wb_f62_tenant_status",
);

export const websiteBuilderCrdtCobuildF63 = createFeatureStateTable(
  "website_builder_crdt_cobuild_f63",
  "idx_wb_f63_tenant_status",
);

export const websiteBuilderNlDbAdminF64 = createFeatureStateTable(
  "website_builder_nl_db_admin_f64",
  "idx_wb_f64_tenant_status",
);

export const websiteBuilderPreviewLinkF65 = createFeatureStateTable(
  "website_builder_preview_link_f65",
  "idx_wb_f65_tenant_status",
);

export const websiteBuilderF61SeedRuns = sqliteTable(
  "website_builder_f61_seed_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    generatorId: text("generator_id").notNull(),
    targetTable: text("target_table").notNull(),
    rowsGenerated: integer("rows_generated").notNull(),
    schemaIntrospected: integer("schema_introspected").notNull().default(0),
    piiDetectedCount: integer("pii_detected_count").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    seedSha256: text("seed_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f61_seed_tenant_gen").on(
      table.tenantId,
      table.generatorId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF62PrdRevisions = sqliteTable(
  "website_builder_f62_prd_revisions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    plannerId: text("planner_id").notNull(),
    nodeCount: integer("node_count").notNull(),
    edgeCount: integer("edge_count").notNull(),
    buildNowTriggered: integer("build_now_triggered").notNull().default(0),
    markdownBytes: integer("markdown_bytes").notNull(),
    specSha256: text("spec_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f62_prd_tenant_pln").on(
      table.tenantId,
      table.plannerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF63CrdtOps = sqliteTable(
  "website_builder_f63_crdt_ops",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    sessionId: text("session_id").notNull(),
    actorId: text("actor_id").notNull(),
    opType: text("op_type").notNull(),
    turnLockState: text("turn_lock_state").notNull(),
    clockTick: integer("clock_tick").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    stateSha256: text("state_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f63_crdt_tenant_ses").on(
      table.tenantId,
      table.sessionId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF64AdminQueries = sqliteTable(
  "website_builder_f64_admin_queries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    drawerId: text("drawer_id").notNull(),
    actorId: text("actor_id").notNull(),
    targetTable: text("target_table").notNull(),
    operation: text("operation").notNull(),
    rowsAffected: integer("rows_affected").notNull().default(0),
    parameterized: integer("parameterized").notNull().default(1),
    latencyMs: integer("latency_ms").notNull(),
    querySha256: text("query_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f64_adm_tenant_drw").on(
      table.tenantId,
      table.drawerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF65PreviewAccesses = sqliteTable(
  "website_builder_f65_preview_accesses",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    linkId: text("link_id").notNull(),
    accessMode: text("access_mode").notNull(),
    allowed: integer("allowed").notNull().default(1),
    reason: text("reason").notNull(),
    tokenSha256: text("token_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f65_prv_tenant_lnk").on(
      table.tenantId,
      table.linkId,
      table.createdAt,
    ),
  ],
);

// --- Batch 14 (R36-F66..R36-F70) ---

export const websiteBuilderGithubPrSyncF66 = createFeatureStateTable(
  "website_builder_github_pr_sync_f66",
  "idx_wb_f66_tenant_updated",
);

export const websiteBuilderSwarmEscalationF67 = createFeatureStateTable(
  "website_builder_swarm_escalation_f67",
  "idx_wb_f67_tenant_updated",
);

export const websiteBuilderSovereignDeployerF68 = createFeatureStateTable(
  "website_builder_sovereign_deployer_f68",
  "idx_wb_f68_tenant_updated",
);

export const websiteBuilderCustomDomainF69 = createFeatureStateTable(
  "website_builder_custom_domain_f69",
  "idx_wb_f69_tenant_updated",
);

export const websiteBuilderDockerK8sExportF70 = createFeatureStateTable(
  "website_builder_docker_k8s_export_f70",
  "idx_wb_f70_tenant_updated",
);

export const websiteBuilderF66PrSyncRuns = sqliteTable(
  "website_builder_f66_pr_sync_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    syncId: text("sync_id").notNull(),
    branchName: text("branch_name").notNull(),
    filesChanged: integer("files_changed").notNull(),
    rebaseMode: text("rebase_mode").notNull(),
    cleanDiff: integer("clean_diff").notNull().default(1),
    diffSha256: text("diff_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f66_pr_tenant_sync").on(
      table.tenantId,
      table.syncId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF67EscalationHandoffs = sqliteTable(
  "website_builder_f67_escalation_handoffs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    escalationId: text("escalation_id").notNull(),
    targetSwarm: text("target_swarm").notNull(),
    prdIncluded: integer("prd_included").notNull().default(1),
    astMapIncluded: integer("ast_map_included").notNull().default(1),
    latencyMs: integer("latency_ms").notNull(),
    bundleSha256: text("bundle_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f67_esc_tenant_esc").on(
      table.tenantId,
      table.escalationId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF68DeployRuns = sqliteTable(
  "website_builder_f68_deploy_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deployerId: text("deployer_id").notNull(),
    targetPlatform: text("target_platform").notNull(),
    preflightPassed: integer("preflight_passed").notNull().default(1),
    missingEnvCount: integer("missing_env_count").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    deploySha256: text("deploy_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f68_dep_tenant_dep").on(
      table.tenantId,
      table.deployerId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF69DomainVerifications = sqliteTable(
  "website_builder_f69_domain_verifications",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    domainId: text("domain_id").notNull(),
    hostname: text("hostname").notNull(),
    dnsVerified: integer("dns_verified").notNull().default(0),
    tlsVersion: text("tls_version").notNull(),
    edgeCacheEnabled: integer("edge_cache_enabled").notNull().default(1),
    verifySha256: text("verify_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f69_dom_tenant_dom").on(
      table.tenantId,
      table.domainId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF70ExportBundles = sqliteTable(
  "website_builder_f70_export_bundles",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    exportId: text("export_id").notNull(),
    baseImage: text("base_image").notNull(),
    helmIncluded: integer("helm_included").notNull().default(1),
    sbomIncluded: integer("sbom_included").notNull().default(1),
    vendorPhoneHome: integer("vendor_phone_home").notNull().default(0),
    bundleSha256: text("bundle_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f70_exp_tenant_exp").on(
      table.tenantId,
      table.exportId,
      table.createdAt,
    ),
  ],
);

// --- Batch 15 (R36-F71..R36-F75) ---

export const websiteBuilderFlagsTelemetryF71 = createFeatureStateTable(
  "website_builder_flags_telemetry_f71",
  "idx_wb_f71_tenant_updated",
);

export const websiteBuilderDlpSastGateF72 = createFeatureStateTable(
  "website_builder_dlp_sast_gate_f72",
  "idx_wb_f72_tenant_updated",
);

export const websiteBuilderSbomAuditorF73 = createFeatureStateTable(
  "website_builder_sbom_auditor_f73",
  "idx_wb_f73_tenant_updated",
);

export const websiteBuilderRebacTemplatesF74 = createFeatureStateTable(
  "website_builder_rebac_templates_f74",
  "idx_wb_f74_tenant_updated",
);

export const websiteBuilderAppBuilderMcpF75 = createFeatureStateTable(
  "website_builder_app_builder_mcp_f75",
  "idx_wb_f75_tenant_updated",
);

export const websiteBuilderF71TelemetryInjections = sqliteTable(
  "website_builder_f71_telemetry_injections",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    configId: text("config_id").notNull(),
    sdkTarget: text("sdk_target").notNull(),
    noopFallback: integer("noop_fallback").notNull().default(0),
    filesInstrumented: integer("files_instrumented").notNull(),
    privacyBeaconsEnabled: integer("privacy_beacons_enabled")
      .notNull()
      .default(1),
    injectionSha256: text("injection_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f71_inj_tenant_cfg").on(
      table.tenantId,
      table.configId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF72SastScans = sqliteTable(
  "website_builder_f72_sast_scans",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    gateId: text("gate_id").notNull(),
    scanStage: text("scan_stage").notNull(),
    criticalCount: integer("critical_count").notNull().default(0),
    highCount: integer("high_count").notNull().default(0),
    waivedCount: integer("waived_count").notNull().default(0),
    blocked: integer("blocked").notNull().default(0),
    scanSha256: text("scan_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f72_scan_tenant_gate").on(
      table.tenantId,
      table.gateId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF73SbomReports = sqliteTable(
  "website_builder_f73_sbom_reports",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    auditorId: text("auditor_id").notNull(),
    packageCount: integer("package_count").notNull(),
    criticalCves: integer("critical_cves").notNull().default(0),
    bannedLicenses: integer("banned_licenses").notNull().default(0),
    hallucinatedPackages: integer("hallucinated_packages").notNull().default(0),
    passed: integer("passed").notNull().default(1),
    sbomSha256: text("sbom_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f73_sbom_tenant_aud").on(
      table.tenantId,
      table.auditorId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF74GovernanceChecks = sqliteTable(
  "website_builder_f74_governance_checks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    templateId: text("template_id").notNull(),
    actorRole: text("actor_role").notNull(),
    lockedShellIntact: integer("locked_shell_intact").notNull().default(1),
    bypassAttempted: integer("bypass_attempted").notNull().default(0),
    allowed: integer("allowed").notNull().default(1),
    shellHashSha256: text("shell_hash_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f74_gov_tenant_tpl").on(
      table.tenantId,
      table.templateId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF75McpInvocations = sqliteTable(
  "website_builder_f75_mcp_invocations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    agentId: text("agent_id").notNull(),
    activeSandboxes: integer("active_sandboxes").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    succeeded: integer("succeeded").notNull().default(1),
    resultSha256: text("result_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f75_mcp_tenant_srv").on(
      table.tenantId,
      table.serverId,
      table.createdAt,
    ),
  ],
);

// Batch 16 (R36-F76..R36-F80)

export const websiteBuilderScreenshotCloneF76 = sqliteTable(
  "website_builder_screenshot_clone_f76",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f76_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f76_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderExpoMobileExportF77 = sqliteTable(
  "website_builder_expo_mobile_export_f77",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f77_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f77_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderOrgPatternMemoryF78 = sqliteTable(
  "website_builder_org_pattern_memory_f78",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f78_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f78_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderModelLicenseAuditF79 = sqliteTable(
  "website_builder_model_license_audit_f79",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f79_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f79_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderAutonomousNlExecF80 = sqliteTable(
  "website_builder_autonomous_nl_exec_f80",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("active"),
    payloadJson: text("payload_json").notNull(),
    auditChecksum: text("audit_checksum").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: integer("deleted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_wb_f80_tenant_idem").on(
      table.tenantId,
      table.idempotencyKey,
    ),
    index("idx_wb_f80_tenant_updated").on(table.tenantId, table.updatedAt),
  ],
);

export const websiteBuilderF76CloneRuns = sqliteTable(
  "website_builder_f76_clone_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    configId: text("config_id").notNull(),
    sourceKind: text("source_kind").notNull(),
    ssimScore: real("ssim_score").notNull(),
    flexGridNormalized: integer("flex_grid_normalized").notNull().default(1),
    astNodesEmitted: integer("ast_nodes_emitted").notNull(),
    outputSha256: text("output_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f76_runs_tenant_cfg").on(
      table.tenantId,
      table.configId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF77ExpoExports = sqliteTable(
  "website_builder_f77_expo_exports",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    configId: text("config_id").notNull(),
    expoSdkVersion: text("expo_sdk_version").notNull(),
    screensExported: integer("screens_exported").notNull(),
    blockedNativeModules: integer("blocked_native_modules")
      .notNull()
      .default(0),
    qrPreviewLatencyMs: integer("qr_preview_latency_ms").notNull(),
    bundleSha256: text("bundle_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f77_exp_tenant_cfg").on(
      table.tenantId,
      table.configId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF78MemoryEntries = sqliteTable(
  "website_builder_f78_memory_entries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    memoryId: text("memory_id").notNull(),
    patternKey: text("pattern_key").notNull(),
    buildPassDeltaPct: real("build_pass_delta_pct").notNull(),
    deprecated: integer("deprecated").notNull().default(0),
    quarterTag: text("quarter_tag").notNull(),
    entrySha256: text("entry_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f78_mem_tenant_id").on(
      table.tenantId,
      table.memoryId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF79LicenseAudits = sqliteTable(
  "website_builder_f79_license_audits",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    registryId: text("registry_id").notNull(),
    modelId: text("model_id").notNull(),
    weightLicense: text("weight_license").notNull(),
    verdict: text("verdict").notNull(),
    quarantined: integer("quarantined").notNull().default(0),
    estimatedBuildUsd: real("estimated_build_usd").notNull().default(0),
    auditSha256: text("audit_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f79_aud_tenant_reg").on(
      table.tenantId,
      table.registryId,
      table.createdAt,
    ),
  ],
);

export const websiteBuilderF80ExecutionRuns = sqliteTable(
  "website_builder_f80_execution_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    pipelineId: text("pipeline_id").notNull(),
    mcpTool: text("mcp_tool").notNull(),
    hitlApproved: integer("hitl_approved").notNull().default(0),
    greenBuild: integer("green_build").notNull().default(1),
    estimatedLlmUsd: real("estimated_llm_usd").notNull().default(0),
    rollbackRef: text("rollback_ref").notNull(),
    runSha256: text("run_sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_wb_f80_exec_tenant_pipe").on(
      table.tenantId,
      table.pipelineId,
      table.createdAt,
    ),
  ],
);
