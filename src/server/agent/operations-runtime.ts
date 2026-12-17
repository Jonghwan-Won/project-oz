import 'server-only';
import { logEvent } from '@/server/logging';
import { readAgentConfig } from '@/server/agent/config';
import { createOperationService } from '@/server/services/agent-operations';
import { pgOperationStore } from '@/server/services/agent-operation-store';

/** 라우트가 쓰는 작업 서비스 (PostgreSQL 저장소, 환경 변수의 승인자 해시). */
export const operationService = createOperationService({
  store: pgOperationStore,
  approval: () => {
    const cfg = readAgentConfig();
    return cfg.enabled && cfg.writes && cfg.approval
      ? { approverSha256: cfg.approval.approverSha256 }
      : null;
  },
  log: (event, fields) => logEvent('info', event, fields),
});
