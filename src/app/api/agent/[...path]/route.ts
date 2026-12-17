import { agentJson } from '@/server/agent/auth';

// 정의되지 않은 /api/agent/* 경로와 메서드는 모두 같은 404로 응답한다 (존재 여부를 드러내지 않음).
const notFound = () => agentJson({ error: 'not_found' }, 404);
export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
