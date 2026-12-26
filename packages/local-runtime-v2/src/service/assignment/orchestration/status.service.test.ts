import { describe, expect, it, vi } from 'vitest';
import type { LocalBackgroundTaskService } from '@mavis/agent-tools/desktop';
import type { GlobalEvent } from '@mavis/shared/global-events';

import { EventBus } from '../../../infra/event-bus/index.js';
import type {
  SessionAssignment,
  SessionRecord,
  SessionSystemOwner,
} from '../../session-system/index.js';
import type { TurnSystemOwner } from '../../turn-system/index.js';
import { bunnyCompositionOptions } from '../../../application/session/bunny-availability.js';
import type { LocalRuntimeApplication } from '../../../application/session/process-local-application-contract.js';
import type { AssignmentOptions, AssignmentStatus } from '../contracts.js';
import { AssignmentReportService } from './report.service.js';
import { createAssignmentFacts, type AssignmentStatusOptions } from './status.service.js';
import { AssignmentUpdateService } from './update.service.js';

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'task-session-1',
    agentName: 'mavis',
    workspaceDir: '/tmp/workspace',
    isDefaultWorkspace: false,
    status: 'idle',
    archived: false,
    title: 'Implement fix',
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as SessionRecord;
}

function makeAssignment(overrides: Partial<SessionAssignment> = {}): SessionAssignment {
  return {
    assignerSessionId: 'bunny-main',
    assignerAgentName: 'bunny',
    assignerWasRoot: true,
    assignedAt: 1_000,
    reportBack: true,
    ...overrides,
  } as SessionAssignment;
}

function makeStatusOptions(
  backgroundTasks?: AssignmentStatusOptions['backgroundTasks'],
): AssignmentStatusOptions {
  const sessions = {
    queue: {
      repository: {
        listPendingSessionIds: vi.fn(async () => []),
      },
    },
    repositories: {
      sessions: {
        get: vi.fn(async () => makeSession()),
      },
      messages: {
        listTurn: vi.fn(async () => []),
        resolveTurnSource: vi.fn(async () => undefined),
      },
    },
  } as unknown as SessionSystemOwner;

  const inspection = {
    latestTurnActivity: vi.fn(async () => ({
      turnId: 'turn-1',
      acceptedAtMs: 1_100,
      completedAtMs: 1_900,
    })),
    latestExecutionTurn: vi.fn(async () => ({
      turnId: 'turn-1',
      acceptedAtMs: 1_100,
      completedAtMs: 1_900,
    })),
  } as unknown as TurnSystemOwner['inspection'];

  return {
    sessions,
    inspection,
    permissions: {
      listPending: vi.fn(async () => []),
    },
    questionnaires: {
      getPending: vi.fn(async () => undefined),
    },
    ...(backgroundTasks ? { backgroundTasks } : {}),
  };
}

describe('createAssignmentFacts backgroundTasks list contract', () => {
  it('handles array return values from process-local backgroundTasks.list without throwing', async () => {
    const list = vi.fn(async () => []);
    const backgroundTasks: NonNullable<LocalRuntimeApplication['backgroundTasks']> = { list };
    const facts = createAssignmentFacts(makeStatusOptions(backgroundTasks));
    const session = makeSession({ status: 'idle' });

    const status = await facts.status(session);

    expect(status.state).toBe('completed');
    expect(await facts.hasRunningBackgroundTask?.(session.sessionId)).toBe(false);
    expect(list).toHaveBeenCalledWith({
      ownerSessionId: session.sessionId,
      statuses: ['running'],
      limit: 20,
    });
  });

  it('keeps finished rounds running when array-returning backgroundTasks.list reports active background work', async () => {
    const list = vi.fn(async () => [
      { kind: 'bash', metadata: { executionMode: 'managed_foreground' } },
      { kind: 'subagent', metadata: { executionMode: 'background' } },
    ]);
    const facts = createAssignmentFacts(makeStatusOptions({ list }));
    const session = makeSession({ status: 'idle' });

    expect((await facts.status(session)).state).toBe('running');
    expect(await facts.hasRunningBackgroundTask?.(session.sessionId)).toBe(true);
  });

  it('ignores managed_foreground bash entries returned in a bare array', async () => {
    const list = vi.fn(async () => [
      { kind: 'bash', metadata: { executionMode: 'managed_foreground' } },
    ]);
    const facts = createAssignmentFacts(makeStatusOptions({ list }));
    const session = makeSession({ status: 'idle' });

    expect((await facts.status(session)).state).toBe('completed');
    expect(await facts.hasRunningBackgroundTask?.(session.sessionId)).toBe(false);
  });

  it('still supports paged { items } return values from LocalBackgroundTaskService.list', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({
        items: [{ kind: 'bash', metadata: { executionMode: 'managed_foreground' } }],
      })
      .mockResolvedValueOnce({ items: [{ kind: 'bash' }] });
    const service = { list } as unknown as LocalBackgroundTaskService;
    const facts = createAssignmentFacts(makeStatusOptions(service));
    const session = makeSession({ status: 'idle' });

    expect((await facts.status(session)).state).toBe('completed');
    expect((await facts.status(session)).state).toBe('completed');
    expect((await facts.status(session)).state).toBe('running');
  });

  it('skips backgroundTasks.list while the session turn itself is still started', async () => {
    const list = vi.fn(async () => [{ kind: 'subagent' }]);
    const facts = createAssignmentFacts(makeStatusOptions({ list }));

    expect((await facts.status(makeSession({ status: 'started' }))).state).toBe('running');
    expect(list).not.toHaveBeenCalled();
  });

  it('omits hasRunningBackgroundTask when backgroundTasks is not provided', async () => {
    const facts = createAssignmentFacts(makeStatusOptions());

    expect(facts.hasRunningBackgroundTask).toBeUndefined();
    expect((await facts.status(makeSession({ status: 'idle' }))).state).toBe('completed');
  });
});

describe('Assignment update and report callbacks with array-returning backgroundTasks.list', () => {
  it('publishes assignment updates cleanly without logging "Assignment update failed"', async () => {
    const events = new EventBus<GlobalEvent>();
    const session = makeSession({ sessionId: 'task-update-1', status: 'idle' });
    const assignment = makeAssignment();
    const list = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ kind: 'subagent' }]);
    const facts = createAssignmentFacts(makeStatusOptions({ list }));
    const published: AssignmentStatus[] = [];
    const logger = { warn: vi.fn() };

    const updates = new AssignmentUpdateService({
      sessions: {
        get: vi.fn(async (id) => (id === session.sessionId ? session : undefined)),
      },
      tasks: {
        get: vi.fn(async (id) => (id === session.sessionId ? assignment : undefined)),
        assignerOf: (id) => (id === session.sessionId ? 'bunny-main' : undefined),
      },
      status: async (currentSession) => ({
        session: currentSession,
        ...(await facts.status(currentSession)),
      }),
      events,
      publish: (status) => {
        published.push(status);
      },
      logger,
    });

    try {
      events.write({
        type: 'session.finish',
        timestamp: 2_000,
        payload: { sessionId: session.sessionId, turnId: 'turn-1' },
      } as GlobalEvent);
      await vi.waitFor(() => expect(published).toHaveLength(1));

      events.write({
        type: 'background_task.updated',
        timestamp: 2_100,
        payload: { sessionId: session.sessionId },
      } as unknown as GlobalEvent);
      await vi.waitFor(() => expect(published).toHaveLength(2));

      expect(published.map((item) => item.state)).toEqual(['completed', 'running']);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await updates.close();
    }
  });

  it('reports finished task rounds and holds active background work without logging "Assignment report operation failed"', async () => {
    const events = new EventBus<GlobalEvent>();
    const taskSession = makeSession({ sessionId: 'task-report-1', status: 'idle' });
    const coordinatorSession = makeSession({
      sessionId: 'bunny-main',
      agentName: 'bunny',
      status: 'started',
    });
    const assignment = makeAssignment();
    const list = vi.fn(async () => [] as readonly { kind?: string; metadata?: Record<string, unknown> }[]);
    const facts = createAssignmentFacts(makeStatusOptions({ list }));
    const logger = { warn: vi.fn() };
    const onDelivered = vi.fn();

    const reportOptions = {
      sessions: {
        get: vi.fn(async (id: string) => {
          if (id === taskSession.sessionId) return taskSession;
          if (id === coordinatorSession.sessionId) return coordinatorSession;
          return undefined;
        }),
      },
      tasks: {
        get: vi.fn(async (id: string) => (id === taskSession.sessionId ? assignment : undefined)),
        list: vi.fn(async () => []),
        appendEvent: vi.fn(async () => true),
      },
      worklines: {
        sessionSpace: vi.fn(() => undefined),
      },
      assets: vi.fn(async () => []),
      agents: {
        currentRoot: vi.fn(async () => coordinatorSession.sessionId),
      },
      facts,
      events,
      logger,
      nowMs: () => 2_500,
    } as unknown as AssignmentOptions;

    const reports = new AssignmentReportService(reportOptions, onDelivered);
    try {
      // With a real background task still running, the report is held rather than throwing.
      list.mockResolvedValueOnce([{ kind: 'subagent' }]);
      events.write({
        type: 'session.finish',
        timestamp: 2_000,
        payload: { sessionId: taskSession.sessionId, turnId: 'turn-bg' },
      } as GlobalEvent);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reports.awaiting(taskSession.sessionId)).toBe(false);
      expect(logger.warn).not.toHaveBeenCalled();

      // Once no background task runs (empty bare array), the report is queued cleanly.
      list.mockResolvedValueOnce([]);
      events.write({
        type: 'session.finish',
        timestamp: 2_100,
        payload: { sessionId: taskSession.sessionId, turnId: 'turn-done' },
      } as GlobalEvent);
      await vi.waitFor(() => expect(reports.awaiting(taskSession.sessionId)).toBe(true));

      expect(onDelivered).toHaveBeenCalledWith(taskSession.sessionId);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await reports.close();
    }
  });
});

describe('bunnyCompositionOptions type contract', () => {
  it('forwards typed array-returning and LocalBackgroundTaskService instances without unsafe casts', () => {
    const arrayService: NonNullable<LocalRuntimeApplication['backgroundTasks']> = {
      list: vi.fn(async () => []),
    };
    const pagedService = {
      list: vi.fn(async () => ({ items: [] })),
    } as unknown as LocalBackgroundTaskService;
    const bindClosedTaskRoute = vi.fn();
    const lateBunny = {
      userInputTurns: undefined,
      mayCoordinate: () => true,
    };

    const arrayResult = bunnyCompositionOptions(
      {
        prepared: {
          backgroundTasks: {
            service: arrayService,
            bindClosedTaskRoute,
          },
        },
      },
      lateBunny,
    );
    const pagedResult = bunnyCompositionOptions(
      {
        prepared: {
          backgroundTasks: {
            service: pagedService,
            bindClosedTaskRoute,
          },
        },
      },
      lateBunny,
    );

    expect(arrayResult.backgroundTasks).toBe(arrayService);
    expect(pagedResult.backgroundTasks).toBe(pagedService);
    arrayResult.bindClosedTaskBackgroundRoute('route-1');
    expect(bindClosedTaskRoute).toHaveBeenCalledWith('route-1');
  });
});
