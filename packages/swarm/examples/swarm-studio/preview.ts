// Deterministic preview fixtures for `?preview=active` and `?preview=empty`.
// Uses synthetic project names and paths only (no private names or local paths).

import { previewMode, registerPreviewFixtures } from "./bridge.ts";
import type {
  ActivityEvent,
  CaptureView,
  CatalogModel,
  ChannelView,
  DecisionView,
  EdgeView,
  MemberView,
  MetricsSnapshot,
  MissionRow,
  MissionSnapshot,
  NodeView,
  PostView,
  PresetView,
  SwarmEvidenceItem,
  ThreadView,
  WorkspaceView,
} from "./contracts.ts";

if (previewMode) {
  const now = Date.UTC(2026, 11, 14, 10, 30, 0);

  const roots =
    previewMode === "empty"
      ? []
      : [
          {
            id: "root-11111111111111111111111111111111",
            rev: 3,
            name: "project-alpha",
            remote: { host: "git.example.test", path: "labs/project-alpha" },
            base: "main",
            source: "config" as const,
          },
          {
            id: "root-22222222222222222222222222222222",
            rev: 1,
            name: "project-beta",
            remote: { host: "git.example.test", path: "labs/project-beta" },
            base: "main",
            source: "config" as const,
          },
          {
            id: "root-33333333333333333333333333333333",
            rev: 2,
            name: "local-tools",
            remote: null,
            base: "main",
            source: "action" as const,
          },
        ];

  const presets: PresetView[] = [
    {
      id: "parallel-build",
      title: "Параллельная реализация и кросс-ревью",
      description: "Координатор, раздельные области владения и обязательная независимая проверка.",
      defaultGoal: {
        title: "Реализовать целевой модуль с кросс-ревью",
        line: "Сборка, независимая проверка и сводный отчёт.",
      },
      workspaceMode: "inherit",
      requireIndependentReview: true,
      maxLiveMembers: 12,
      maxDepth: 2,
      buildProfileId: "cargo-shared",
    },
    {
      id: "isolated-branches",
      title: "Изолированные ветки по подсистемам",
      description: "Отдельный worktree на каждого автора и явная интеграция после проверки.",
      workspaceMode: "branch",
      requireIndependentReview: true,
      maxLiveMembers: 8,
      maxDepth: 2,
      buildProfileId: null,
    },
  ];

  const catalogModels: CatalogModel[] = [
    {
      harness: "claude-sonnet",
      model: "sonnet-4",
      displayName: "Sonnet 4",
      efforts: ["medium", "high"],
      supportsMcp: true,
      supportsResume: true,
      supportsLiveSteer: false,
      recommendedRoles: ["coordinator", "worker"],
    },
    {
      harness: "claude-opus",
      model: "opus-4",
      displayName: "Opus 4",
      efforts: ["high"],
      supportsMcp: true,
      supportsResume: true,
      supportsLiveSteer: false,
      recommendedRoles: ["worker", "verifier"],
    },
    {
      harness: "codex-astra",
      model: "astra-5",
      displayName: "Astra 5",
      efforts: ["high"],
      supportsMcp: true,
      supportsResume: true,
      supportsLiveSteer: true,
      recommendedRoles: ["worker", "verifier"],
    },
  ];

  const missions: MissionRow[] =
    previewMode === "empty"
      ? []
      : [
          {
            mission: "m_alpha_core",
            title: "Верификация ядра и симулятора",
            line: "Доказательства ядра, интеграция симулятора и перекрёстное ревью.",
            project: { id: roots[0]!.id, label: "project-alpha" },
            state: "running",
            activeWorkers: 4,
            progress: {
              fraction: 0.62,
              planRev: 3,
              unit: "rounds",
              criticalSteps: 14,
              totalWork: 53,
              toolCalls: 86,
              parallelism: 3.8,
              activeWorkers: 4,
              acceptedNodes: 8,
              requiredNodes: 15,
              bottleneck: {
                nodeId: "n-kernel-fix",
                title: "Исправление инварианта ядра",
                member: "writer-1",
                state: "running",
                slack: 0,
                delayMs: 420_000,
              },
            },
            attention: true,
            attentionCount: 2,
            updated: now - 30_000,
            created: now - 3_600_000,
            rev: 19,
            open_board: "/apps/swarm-studio#/m/m_alpha_core/overview",
          },
          {
            mission: "m_alpha_cli",
            title: "Обновление CLI и схем валидации",
            line: "Независимый сворм в том же проекте по непересекающимся файлам.",
            project: { id: roots[0]!.id, label: "project-alpha" },
            state: "running",
            activeWorkers: 2,
            progress: {
              fraction: 0.35,
              planRev: 1,
              unit: "rounds",
              criticalSteps: 5,
              totalWork: 9,
              toolCalls: 24,
              parallelism: 1.8,
              activeWorkers: 2,
              acceptedNodes: 2,
              requiredNodes: 6,
            },
            attention: false,
            attentionCount: 0,
            updated: now - 180_000,
            created: now - 1_800_000,
            rev: 7,
            open_board: "/apps/swarm-studio#/m/m_alpha_cli/overview",
          },
          {
            mission: "m_beta_sync",
            title: "Миграция очередей и контрактов",
            line: "Поставлена на паузу до согласования схемы.",
            project: { id: roots[1]!.id, label: "project-beta" },
            state: "paused",
            activeWorkers: 0,
            progress: {
              fraction: 0.48,
              planRev: 2,
              unit: "rounds",
              criticalSteps: 7,
              totalWork: 14,
              toolCalls: 31,
              parallelism: 2.0,
              activeWorkers: 0,
              acceptedNodes: 4,
              requiredNodes: 9,
            },
            attention: false,
            attentionCount: 0,
            updated: now - 1_200_000,
            created: now - 7_200_000,
            rev: 11,
            open_board: "/apps/swarm-studio#/m/m_beta_sync/overview",
          },
          {
            mission: "m_local_audit",
            title: "Аудит локальных утилит сборки",
            line: "Проверка завершена, все гейты приняты.",
            project: { id: roots[2]!.id, label: "local-tools" },
            state: "completed",
            activeWorkers: 0,
            progress: {
              fraction: 1,
              planRev: 2,
              unit: "rounds",
              criticalSteps: 8,
              totalWork: 18,
              toolCalls: 42,
              parallelism: 2.25,
              activeWorkers: 0,
              acceptedNodes: 6,
              requiredNodes: 6,
            },
            attention: false,
            attentionCount: 0,
            updated: now - 10_800_000,
            created: now - 18_000_000,
            rev: 14,
            open_board: "/apps/swarm-studio#/m/m_local_audit/overview",
          },
        ];

  const sampleMetrics = (m: MissionRow): MetricsSnapshot => ({
    mission: m.mission,
    planRev: m.progress.planRev,
    throughSeq: 43,
    asOf: now,
    unit: m.progress.unit,
    coverage: "exact",
    criticalSteps: m.progress.criticalSteps ?? 0,
    totalWork: m.progress.totalWork ?? 0,
    toolCalls: m.progress.toolCalls ?? 0,
    coordinationCalls: 6,
    overheadWork: 1,
    parallelism: m.progress.parallelism ?? null,
    activeWorkers: m.activeWorkers,
    baselineSpan: 22,
    remainingSpan: m.state === "completed" ? 0 : 8,
    forecastFraction: m.progress.fraction,
    acceptedNodes: m.progress.acceptedNodes ?? 0,
    requiredNodes: m.progress.requiredNodes ?? 0,
    isBarrierStructured: true,
    stages: [
      { phase: "scout", title: "Разведка", baselineSpan: 4, completedSpan: 4, remainingSpan: 0, waiting: false, state: "done" },
      { phase: "arena", title: "Дизайн", baselineSpan: 5, completedSpan: 5, remainingSpan: 0, waiting: false, state: "done" },
      { phase: "build", title: "Реализация", baselineSpan: 8, completedSpan: 5, remainingSpan: 3, waiting: false, state: m.state === "completed" ? "done" : "active" },
      { phase: "review", title: "Ревью", baselineSpan: 5, completedSpan: 0, remainingSpan: 5, waiting: m.state === "running", state: m.state === "completed" ? "done" : "waiting" },
    ],
    lanes: [
      {
        nodeId: "n-scout",
        threadId: "t-proof",
        title: "Разведка зависимостей",
        member: "scout-1",
        earliestStart: 0,
        earliestFinish: 4,
        weight: 4,
        residual: 0,
        slack: 0,
        onCriticalPath: true,
        state: "accepted",
        waiting: false,
      },
      {
        nodeId: "n-kernel-fix",
        threadId: "t-proof",
        title: "Исправление инварианта ядра",
        member: "writer-1",
        earliestStart: 4,
        earliestFinish: 12,
        weight: 8,
        residual: 3,
        slack: 0,
        onCriticalPath: true,
        state: "running",
        waiting: false,
      },
      {
        nodeId: "n-sim-suite",
        threadId: "t-sim",
        title: "Прогон симулятора",
        member: "writer-2",
        earliestStart: 4,
        earliestFinish: 10,
        weight: 6,
        residual: 2,
        slack: 2,
        onCriticalPath: false,
        state: "running",
        waiting: true,
      },
      {
        nodeId: "n-cross-review",
        threadId: "t-proof",
        title: "Кросс-ревью и синтез",
        member: "verifier-1",
        earliestStart: 12,
        earliestFinish: 17,
        weight: 5,
        residual: 5,
        slack: 0,
        onCriticalPath: true,
        state: "ready",
        waiting: false,
      },
    ],
    criticalChain: ["n-scout", "n-kernel-fix", "n-cross-review"],
    tiedPaths: [["n-scout", "n-sim-suite", "n-cross-review"]],
    bottlenecks: m.progress.bottleneck ? [m.progress.bottleneck] : [],
    timeBreakdown: {
      executionMs: 1_940_000,
      operationWaitMs: 320_000,
      humanWaitMs: 180_000,
      buildMs: 260_000,
    },
    replanMarker:
      m.progress.planRev > 1
        ? { priorRev: m.progress.planRev - 1, deltaFraction: -0.04, reason: "Добавлен узел повторного ревью инварианта" }
        : null,
  });

  const threadsByMission: Record<string, ThreadView[]> = {
    m_alpha_core: [
      {
        id: "t-proof",
        phase: "build",
        ordinal: 1,
        title: "Ядро и доказательства",
        goal: "Устранить расхождение границ и получить подпись независимого ревьюера.",
        criteria: [
          "Все инварианты модуля проходят проверку без пропусков",
          "Сборка через контролируемый брокер зелёная",
          "Независимое ревью выполнено отличной моделью",
        ],
        state: "active",
        nodeCount: 4,
        acceptedCount: 2,
        requiredCount: 4,
        ownedPaths: ["crates/kernel/src/", "proofs/invariant.lean"],
        reviewerPair: { writer: "writer-1", reviewer: "verifier-1" },
        currentDigest: "sha256:9f4b21c8a0e7",
        nextGate: "Подпись @verifier-1",
        blockers: [],
        evidenceRefs: ["#41", "art:diff-kernel-41"],
        rev: 4,
      },
      {
        id: "t-sim",
        phase: "build",
        ordinal: 2,
        title: "Симулятор нагрузки",
        goal: "Проверить детерминизм очереди и перезапуск хоста на синтетических трассах.",
        criteria: [
          "Ноль дублированных внешних отправок при обрыве",
          "Скриншот-отчёт прикреплён в ленту",
        ],
        state: "blocked",
        nodeCount: 3,
        acceptedCount: 2,
        requiredCount: 3,
        ownedPaths: ["crates/sim/src/"],
        reviewerPair: { writer: "writer-2", reviewer: "verifier-1" },
        currentDigest: "sha256:4a10de88c2f1",
        nextGate: "Ожидание проверки чекпоинта #32",
        blockers: ["Ожидание подтверждения порога задержки владельцем"],
        evidenceRefs: ["#32"],
        rev: 3,
      },
    ],
  };

  const nodesByThread: Record<string, NodeView[]> = {
    "t-proof": [
      {
        id: "n-scout",
        thread: "t-proof",
        title: "Разведка зависимостей",
        kind: "work",
        estimate: 4,
        creditedRounds: 4,
        residual: 0,
        state: "accepted",
        required: true,
        owner: "scout-1",
        reviewer: "verifier-1",
        paths: ["crates/kernel/"],
        criteria: ["Карта модулей собрана"],
        waits: [],
        evidence: [{ kind: "receipt", ref: "#18", digest: "sha256:1a2b3c4d", by: "scout-1", note: "Сводка модулей", at: now - 2_400_000 }],
        digest: "sha256:1a2b3c4d",
        rev: 2,
      },
      {
        id: "n-kernel-fix",
        thread: "t-proof",
        title: "Исправление инварианта ядра",
        kind: "fix",
        estimate: 8,
        creditedRounds: 5,
        residual: 3,
        state: "running",
        required: true,
        owner: "writer-1",
        reviewer: "verifier-1",
        paths: ["crates/kernel/src/"],
        criteria: ["Тесты ядра зелёные"],
        waits: [],
        evidence: [{ kind: "diff", ref: "art:diff-kernel-41", digest: "sha256:9f4b21c8a0e7", by: "writer-1", note: "Патч кандидата #41", at: now - 300_000 }],
        digest: "sha256:9f4b21c8a0e7",
        rev: 4,
      },
    ],
    "t-sim": [
      {
        id: "n-sim-suite",
        thread: "t-sim",
        title: "Прогон симулятора",
        kind: "work",
        estimate: 6,
        creditedRounds: 4,
        residual: 2,
        state: "blocked",
        required: true,
        owner: "writer-2",
        reviewer: "verifier-1",
        paths: ["crates/sim/src/"],
        criteria: ["Отчёт трасс готов"],
        waits: ["dec-1"],
        evidence: [],
        digest: "sha256:4a10de88c2f1",
        rev: 2,
      },
    ],
  };

  const sampleEdges: EdgeView[] = [
    { pred: "n-scout", succ: "n-kernel-fix", kind: "depends", introduced: 1 },
    { pred: "n-kernel-fix", succ: "n-cross-review", kind: "review", introduced: 1 },
  ];

  const sampleMembers: MemberView[] = [
    {
      id: "mem-coord",
      name: "coordinator",
      displayLabel: "[sonnet-4 high] coordinator",
      role: "coordinator",
      parent: null,
      groupId: null,
      generation: 1,
      model: { harness: "claude-sonnet", model: "sonnet-4", effort: "high" },
      state: "working",
      legacyState: "working",
      session: "sess-coord-1",
      recentTools: ["list", "message"],
      workspaceId: "ws-main",
      workspaceMode: "inherit",
      ownedPaths: [],
      wait: null,
      reason: null,
      pendingInboxCount: 0,
      lastReadSeq: 43,
      lastPostSeq: 43,
      lastActive: now - 40_000,
      rev: 5,
      currentActivity: "Собирает итоги проверки",
    },
    {
      id: "mem-w1",
      name: "writer-1",
      displayLabel: "[opus-4 high] writer-1",
      role: "worker",
      parent: "coordinator",
      groupId: "writer",
      generation: 1,
      model: { harness: "claude-opus", model: "opus-4", effort: "high" },
      state: "working",
      legacyState: "working",
      session: "sess-w1-1",
      recentTools: ["grep", "read_file"],
      workspaceId: "ws-main",
      workspaceMode: "inherit",
      ownedPaths: ["crates/kernel/src/", "proofs/invariant.lean"],
      wait: null,
      reason: null,
      pendingInboxCount: 1,
      lastReadSeq: 42,
      lastPostSeq: 41,
      lastActive: now - 12_000,
      rev: 8,
      currentNodeId: "n-kernel-fix",
      currentActivity: "Исправляет инвариант по замечанию #42",
    },
    {
      id: "mem-w2",
      name: "writer-2",
      displayLabel: "[astra-5 high] writer-2",
      role: "worker",
      parent: "coordinator",
      groupId: "writer",
      generation: 2,
      model: { harness: "codex-astra", model: "astra-5", effort: "high" },
      state: "operation-wait",
      legacyState: "working",
      session: "sess-w2-2",
      workspaceId: "ws-main",
      workspaceMode: "inherit",
      ownedPaths: ["crates/sim/src/"],
      wait: {
        waiting: true,
        kind: "operation-wait",
        since: now - 90_000,
        label: "Ожидание операции",
      },
      reason: null,
      pendingInboxCount: 0,
      lastReadSeq: 40,
      lastPostSeq: 32,
      lastActive: now - 90_000,
      rev: 6,
      handoffMode: "replayed",
      currentNodeId: "n-sim-suite",
      currentActivity: "Ожидает завершения хостовой операции",
    },
    {
      id: "mem-ver",
      name: "verifier-1",
      displayLabel: "[astra-5 high] verifier-1",
      role: "verifier",
      parent: "coordinator",
      groupId: null,
      generation: 1,
      model: { harness: "codex-astra", model: "astra-5", effort: "high" },
      state: "working",
      legacyState: "working",
      session: "sess-ver-1",
      recentTools: ["inspect", "check"],
      workspaceId: "ws-main",
      workspaceMode: "inherit",
      ownedPaths: [],
      wait: null,
      reason: null,
      pendingInboxCount: 0,
      lastReadSeq: 43,
      lastPostSeq: 42,
      lastActive: now - 25_000,
      rev: 7,
      currentActivity: "Проверяет кандидата #41",
    },
    {
      id: "mem-helper",
      name: "proof-helper",
      displayLabel: "[sonnet-4 medium] proof-helper",
      role: "worker",
      parent: "writer-1",
      groupId: null,
      generation: 1,
      model: { harness: "claude-sonnet", model: "sonnet-4", effort: "medium" },
      state: "working",
      legacyState: "working",
      session: "sess-helper-1",
      recentTools: ["find", "list"],
      workspaceId: "ws-main",
      workspaceMode: "inherit",
      ownedPaths: [],
      wait: null,
      reason: null,
      pendingInboxCount: 0,
      lastReadSeq: 41,
      lastPostSeq: 39,
      lastActive: now - 180_000,
      rev: 3,
      currentActivity: "Ищет пример для проверки",
    },
  ];

  const channels: ChannelView[] = [
    { name: "main", state: "active", creator: "owner", subscribers: ["coordinator", "writer-1", "writer-2", "verifier-1"], unreadCount: 0, rev: 1 },
    { name: "proof", state: "active", creator: "coordinator", subscribers: ["writer-1", "verifier-1"], unreadCount: 2, rev: 1 },
  ];

  const postsByMission: Record<string, PostView[]> = {
    m_alpha_core: [
      {
        seq: 1,
        channel: "main",
        author: "coordinator",
        authorKind: "member",
        generation: 1,
        kind: "contract",
        body: "Границы владения зафиксированы: @writer-1 владеет `crates/kernel/src/`, @writer-2 владеет `crates/sim/src/`. Сборки только через `swarm.build`.",
        preview: "Границы владения зафиксированы…",
        refs: [],
        addresses: { members: ["writer-1", "writer-2"], groups: [], channels: [], all: true },
        recipientCount: 4,
        deliveryState: "seen",
        created: now - 3_500_000,
      },
      {
        seq: 32,
        channel: "main",
        author: "writer-2",
        authorKind: "member",
        generation: 2,
        kind: "checkpoint",
        body: "@coordinator Чекпоинт симулятора готов (digest `sha256:4a10de88c2f1`). Прошу владельца подтвердить порог задержки.",
        preview: "Чекпоинт симулятора готов…",
        refs: [1],
        addresses: { members: ["coordinator"], groups: [], channels: [], all: false },
        recipientCount: 1,
        deliveryState: "seen",
        created: now - 900_000,
      },
      {
        seq: 41,
        channel: "main",
        author: "owner",
        authorKind: "owner",
        kind: "message",
        body: "@coordinator Какой статус проверки инварианта ядра после последнего прогона?",
        preview: "@coordinator Какой статус проверки инварианта ядра…",
        refs: [],
        addresses: { members: ["coordinator"], groups: [], channels: [], all: false },
        recipientCount: 1,
        deliveryState: "delivered",
        created: now - 240_000,
      },
      {
        seq: 42,
        channel: "proof",
        author: "verifier-1",
        authorKind: "member",
        generation: 1,
        kind: "review",
        body: "@writer-1 В кандидате #41 найден граничный случай на пустом интервале. Поправь в том же контексте и отправь новый digest.",
        preview: "Найден граничный случай на пустом интервале…",
        refs: [41],
        addresses: { members: ["writer-1"], groups: [], channels: [], all: false },
        recipientCount: 1,
        deliveryState: "delivered",
        created: now - 120_000,
      },
      {
        seq: 43,
        channel: "main",
        author: "coordinator",
        authorKind: "member",
        generation: 1,
        kind: "result",
        body: "@owner По #41: @verifier-1 вернул точечное замечание (#42), @writer-1 уже вносит правку в ядре. Симулятор (#32) ждёт решения владельца.",
        preview: "По #41: @verifier-1 вернул точечное замечание (#42)…",
        refs: [32, 41, 42],
        addresses: { members: [], groups: [], channels: [], all: false },
        replyTo: 41,
        rootSeq: 41,
        recipientCount: 1,
        deliveryState: "seen",
        created: now - 45_000,
      },
    ],
  };

  const decisionsState: DecisionView[] = [
    {
      id: "dec-1",
      request: "req-sim-threshold",
      node: "n-sim-suite",
      question: "Какой допустимый порог задержки зафиксировать для симулятора?",
      questionRef: "art:dec-1",
      options: [
        { id: "strict-250ms", label: "Строгий порог 250 мс (рекомендуется)" },
        { id: "relaxed-500ms", label: "Расширенный порог 500 мс" },
      ],
      state: "open",
      answerRef: null,
      deadline: now + 3_600_000,
      created: now - 600_000,
    },
  ];

  const sampleCaptures: CaptureView[] = [
    {
      id: "cap-1",
      seq: 32,
      node: "n-sim-suite",
      thread: "t-sim",
      member: "writer-2",
      artifact: "capture-before.png",
      thumb: null,
      digest: "sha256:aa91cc02ef44",
      mime: "image/png",
      bytes: 48_200,
      caption: "Трасса очереди до оптимизации батчинга",
      at: now - 1_500_000,
    },
    {
      id: "cap-2",
      seq: 42,
      node: "n-sim-suite",
      thread: "t-sim",
      member: "writer-2",
      artifact: "capture-after.png",
      thumb: null,
      digest: "sha256:bb74dd19fa88",
      mime: "image/png",
      bytes: 44_910,
      caption: "Трасса очереди после фиксации детерминированного порядка",
      at: now - 300_000,
    },
  ];

  const sampleWorkspaces: WorkspaceView[] = [
    {
      id: "ws-main",
      mode: "inherit",
      base: "main",
      treeId: null,
      cacheId: "cargo-shared",
      state: "active",
      refCount: 4,
      landedRef: null,
    },
  ];

  const samplePatch = [
    "--- a/crates/kernel/src/interval.rs",
    "+++ b/crates/kernel/src/interval.rs",
    "@@ -18,6 +18,9 @@",
    " pub fn clamp_span(start: u64, end: u64) -> u64 {",
    "+    if end <= start {",
    "+        return 0;",
    "+    }",
    "     end - start",
    " }",
  ].join("\n");

  const getPosts = (mission: string): PostView[] => {
    if (!postsByMission[mission]) {
      postsByMission[mission] = [
        {
          seq: 1,
          channel: "main",
          author: "coordinator",
          authorKind: "member",
          generation: 1,
          kind: "brief",
          body: "Миссия запущена. Ожидаю уточнений или новых задач в этом сворме.",
          preview: "Миссия запущена.",
          refs: [],
          addresses: { members: [], groups: [], channels: [], all: false },
          recipientCount: 0,
          deliveryState: "seen",
          created: now - 60_000,
        },
      ];
    }
    return postsByMission[mission]!;
  };

  registerPreviewFixtures({
    call(action, input) {
      switch (action) {
        case "git.root.list":
          return { items: roots, nextCursor: null };
        case "git.root.resolve": {
          const root = roots.find((r) => r.id === input.id && r.rev === input.rev);
          if (!root) throw new Error("Проект не найден в реестре.");
          return {
            root,
            local: `/preview/repos/${root.name}`,
            worktreesRoot: "/preview/worktrees",
          };
        }
        case "swarm.presets":
          return { items: presets };
        case "swarm.preflight": {
          const pin = input.rootPin as { id?: string; rev?: number } | undefined;
          const root = roots.find((r) => r.id === pin?.id) ?? roots[0];
          return {
            resolved: {
              rootId: root?.id ?? "root-11111111111111111111111111111111",
              rev: root?.rev ?? 1,
              label: root?.name ?? "project-alpha",
              base: root?.base ?? "main",
              dirtyCount: 0,
            },
            grants: ["swarm.launch", "swarm.post", "swarm.read"],
            models: catalogModels,
            buildProfile: { id: "cargo-shared", freeBytes: 28_000_000_000, ready: true },
            risks: [],
            blocking: [],
          };
        }
        case "swarm.launch": {
          const pin = input.rootPin as { id?: string } | undefined;
          const root = roots.find((r) => r.id === pin?.id) ?? roots[0];
          const id = `m_new_${missions.length + 1}`;
          const goalTitle =
            typeof input.goal === "string"
              ? input.goal.slice(0, 80)
              : (input.goal as { title?: string } | undefined)?.title ?? "Новый сворм";
          const created: MissionRow = {
            mission: id,
            title: goalTitle,
            line: "Инициализация координатора и плана.",
            project: { id: root?.id ?? "root-new", label: root?.name ?? "project-alpha" },
            state: "running",
            activeWorkers: 1,
            progress: { fraction: null, planRev: 0, unit: "planning", activeWorkers: 1, acceptedNodes: 0, requiredNodes: 0 },
            attention: false,
            attentionCount: 0,
            updated: Date.now(),
            created: Date.now(),
            rev: 1,
            open_board: `/apps/swarm-studio#/m/${encodeURIComponent(id)}/overview`,
          };
          missions.unshift(created);
          return { mission: id, run: `run-${id}`, rev: 1, open_board: created.open_board };
        }
        case "swarm.list":
          return { items: missions, asOf: now, rev: missions.length };
        case "swarm.snapshot": {
          const row = missions.find((m) => m.mission === input.mission) ?? missions[0];
          if (!row) throw new Error("Миссия не найдена.");
          const posts = getPosts(row.mission);
          const snap: MissionSnapshot = {
            ...row,
            goal: { title: row.title, line: row.line },
            phase: { index: 3, total: 4, title: row.state === "completed" ? "Завершено" : "Реализация" },
            boardSeq: posts[posts.length - 1]?.seq ?? 0,
            journalSeq: 120 + row.rev,
            sectionRevs: {
              overview: row.rev,
              roster: row.rev,
              board: posts.length,
              plan: row.progress.planRev,
              metrics: row.rev,
              reel: sampleCaptures.length,
              decisions: decisionsState.length,
            },
            metrics: sampleMetrics(row),
            threadsPreview: threadsByMission[row.mission] ?? [],
            attentionPreview:
              row.mission === "m_alpha_core"
                ? [
                    {
                      id: "att-1",
                      priority: "decision",
                      title: "Подтвердить порог задержки симулятора",
                      detail: "@writer-2 ожидает выбор между 250 мс и 500 мс.",
                      member: "writer-2",
                      nodeId: "n-sim-suite",
                      requestId: "req-sim-threshold",
                      seq: 32,
                      at: now - 600_000,
                    },
                    {
                      id: "att-2",
                      priority: "review",
                      title: "Возврат кандидата #41 на исправление",
                      detail: "@verifier-1 отметил граничный случай в #42.",
                      member: "writer-1",
                      nodeId: "n-kernel-fix",
                      seq: 42,
                      at: now - 120_000,
                    },
                  ]
                : [],
            channelsPreview: channels,
            decisionsPreview: row.mission === "m_alpha_core" ? decisionsState : [],
            workspacesPreview: sampleWorkspaces,
            nextBySection: {},
          };
          return snap;
        }
        case "swarm.status": {
          const row = missions.find((m) => m.mission === input.mission) ?? missions[0];
          if (!row) throw new Error("Миссия не найдена.");
          return {
            ...row,
            run: `run-${row.mission}`,
            boardSeq: getPosts(row.mission).length,
            roster: {
              items: row.mission === "m_alpha_core" ? sampleMembers :
                sampleMembers.slice(0, Math.max(1, row.activeWorkers)).map(m => ({
                  ...m, state: row.state === "running" ? "working" : "waiting",
                  session: null, currentActivity: row.line,
                })),
              asOf: now, rev: row.rev,
            },
          };
        }
        case "swarm.models":
          return { items: catalogModels };
        case "swarm.channel":
          return { mission: String(input.mission ?? ""), rev: 1, items: channels, asOf: now };
        case "swarm.read": {
          const missionId = String(input.mission ?? missions[0]?.mission ?? "");
          const list = getPosts(missionId);
          const channel = input.channel as string | undefined;
          const seqs = input.seqs as number[] | undefined;
          const filtered = seqs?.length
            ? list.filter((p) => seqs.includes(p.seq))
            : !channel || channel === "*"
              ? list
              : list.filter((p) => p.channel === channel);
          const head = list[list.length - 1]?.seq ?? 0;
          return { mission: missionId, items: filtered, through: head, head, asOf: now, rev: list.length };
        }
        case "swarm.post": {
          const missionId = String(input.mission ?? "");
          const list = getPosts(missionId);
          const nextSeq = (list[list.length - 1]?.seq ?? 0) + 1;
          const replyTo = typeof input.replyTo === "number" ? input.replyTo : null;
          list.push({
            seq: nextSeq,
            channel: String(input.channel ?? "main"),
            author: "owner",
            authorKind: "owner",
            kind: (input.kind as PostView["kind"]) ?? "message",
            body: String(input.body ?? ""),
            preview: String(input.body ?? "").slice(0, 120),
            refs: [],
            addresses: { members: ["coordinator"], groups: [], channels: [], all: false },
            replyTo,
            rootSeq: replyTo ?? nextSeq,
            recipientCount: 1,
            deliveryState: "accepted",
            created: Date.now(),
          });
          const row = missions.find((m) => m.mission === missionId);
          const rev = row ? row.rev + 1 : 1;
          return { mission: missionId, rev, seq: nextSeq, recipientCount: 1, rootSeq: replyTo ?? nextSeq };
        }
        case "swarm.thread": {
          const missionId = String(input.mission ?? "");
          const threadId = input.thread as string | undefined;
          const items = threadsByMission[missionId] ?? [];
          return {
            items: threadId ? items.filter((t) => t.id === threadId) : items,
            nodes: threadId ? (nodesByThread[threadId] ?? []) : [],
            edges: sampleEdges,
            asOf: now,
            rev: 3,
          };
        }
        case "swarm.evidence": {
          const items: SwarmEvidenceItem[] = [
            { node: "n-kernel-fix", kind: "diff", ref: "art:diff-kernel-41", digest: "sha256:9f4b21c8a0e7", by: "writer-1", note: "Патч кандидата #41", at: now - 300_000 },
            { node: "n-scout", kind: "receipt", ref: "#18", digest: "sha256:1a2b3c4d", by: "scout-1", note: "Сводка зависимостей", at: now - 2_400_000 },
          ];
          return { items, asOf: now, rev: 3 };
        }
        case "swarm.artifact.read":
          return { text: samplePatch, digest: "sha256:9f4b21c8a0e7" };
        case "swarm.reel":
          return { items: sampleCaptures, asOf: now, rev: 2 };
        case "swarm.activity": {
          const items: ActivityEvent[] = [
            { id: "act-1", kind: "tool", member: String(input.member ?? "writer-1"), node: "n-kernel-fix", summary: "Запущена проверка тестов модуля ядра", at: now - 50_000 },
            { id: "act-2", kind: "post", member: String(input.member ?? "writer-1"), node: "n-kernel-fix", summary: "Опубликован кандидат #41 на ревью", at: now - 160_000 },
          ];
          return { items, asOf: now, rev: 1 };
        }
        case "swarm.pause":
        case "swarm.resume":
        case "swarm.cancel":
        case "swarm.steer":
        case "swarm.interrupt":
        case "swarm.model":
        case "swarm.kill":
        case "swarm.land": {
          const missionId = String(input.mission ?? "");
          const idx = missions.findIndex((m) => m.mission === missionId);
          if (idx >= 0) {
            const cur = missions[idx]!;
            const nextState =
              action === "swarm.pause"
                ? "paused"
                : action === "swarm.resume"
                  ? "running"
                  : action === "swarm.cancel"
                    ? "cancelled"
                    : cur.state;
            missions[idx] = { ...cur, state: nextState, rev: cur.rev + 1, updated: Date.now() };
            return { mission: missionId, command: `cmd-${Date.now()}`, state: "acknowledged", rev: cur.rev + 1 };
          }
          return { mission: missionId, command: `cmd-${Date.now()}`, state: "acknowledged", rev: 1 };
        }
        default:
          return {};
      }
    },
    requests: {
      async open() {
        return decisionsState
          .filter((d) => d.state === "open" && d.request)
          .map((d) => ({
            id: d.request,
            input: {
              kind: "single",
              title: d.question,
              detail: "Решение разблокирует узел симулятора.",
              options: d.options,
            },
          }));
      },
      async answer(id) {
        const idx = decisionsState.findIndex((d) => d.request === id);
        if (idx >= 0) {
          decisionsState[idx] = { ...decisionsState[idx]!, state: "answered" };
        }
        return { accepted: true };
      },
    },
    sessions: {
      async read(session) {
        return {
          records: [
            {
              id: `${session}-r1`,
              seq: 1,
              stream: session,
              type: "session.tool-call",
              schema: 1,
              root: session,
              cause: null,
              at: now - 90_000,
              actor: { kind: "host" },
              data: { tool: "swarm.build", status: "done", summary: "Проверка ядра завершена (0 ошибок)" },
            },
            {
              id: `${session}-r2`,
              seq: 2,
              stream: session,
              type: "session.message",
              schema: 1,
              root: session,
              cause: null,
              at: now - 30_000,
              actor: { kind: "host" },
              data: { text: "Исправляю граничный случай по #42 и готовлю повторный digest." },
            },
          ],
        };
      },
      stream(session, emit) {
        const scenes: Record<string, [string, string][]> = {
          "sess-coord-1": [
            ["swarm.post", "Собираю итоги в одной ветке."],
            ["list", "Кто готов к ревью?"],
            ["decision", "Жду ответ по задержке."],
          ],
          "sess-w1-1": [
            ["edit_file", "Нашёл пропуск. Добавлю проверку!"],
            ["swarm.build", "Проверю сборку с нуля."],
            ["swarm.post", "Передаю правку на ревью."],
          ],
          "sess-ver-1": [
            ["run_command", "Прогоню тест на пустом входе."],
            ["read_file", "Сверю результат с примером."],
            ["message", "Теперь границы совпадают!"],
          ],
          "sess-helper-1": [
            ["grep", "Ищу самый короткий пример."],
            ["write_file", "Сохраню его для теста."],
            ["test", "Попробую ещё раз!"],
          ],
        };
        const steps = scenes[session];
        if (!steps) return () => {};
        const offset = Object.keys(scenes).indexOf(session);
        const frame = (channel: string, data: unknown) => emit({ kind: "frame", channel, data });
        let index = 0;
        let phase = offset === 3 ? 1 : 2;
        function tick() {
          const [name, text] = steps![index % steps!.length]!;
          const callId = String(index);
          if (phase === 0) frame("assistant", { text: text.slice(0, 9) });
          if (phase === 1) frame("delta", text.slice(9));
          if (phase === 2) frame("tool", { kind: "tool-call", name, callId });
          if (phase === 6) {
            frame("tool", { kind: "tool-result", name, callId });
            index++;
          }
          phase = (phase + 1) % 8;
        }
        frame("assistant", { text: steps[0]![1].slice(0, phase === 1 ? 9 : undefined) });
        tick();
        const timer = setInterval(tick, 920 + offset * 140);
        return () => clearInterval(timer);
      },
    },
  });
}
