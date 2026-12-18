/**
 * 메모리 기반 고정 창 호출 제한. 단일 인스턴스(현재 운영 구성)를 전제로 한다.
 * 재시작하면 초기화되지만, 인증 실패 제한과 정상 호출 제한을 따로 둬서 무차별 대입을 늦춘다.
 */
export function createRateLimiter({
  limit,
  windowMs,
  maxKeys = 1000,
  now = Date.now,
}: {
  limit: number;
  windowMs: number;
  maxKeys?: number;
  now?: () => number;
}) {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    /** 허용되면 true. 같은 창 안에서 limit을 넘으면 false. */
    take(key: string) {
      const t = now();
      const current = windows.get(key);
      if (!current || t - current.start >= windowMs) {
        if (!current && windows.size >= maxKeys) {
          // 오래된 창부터 정리한다. 키 수가 무한히 늘지 않게 한다.
          for (const [k, w] of windows)
            if (t - w.start >= windowMs) windows.delete(k);
          if (windows.size >= maxKeys) return false;
        }
        windows.set(key, { start: t, count: 1 });
        return true;
      }
      current.count += 1;
      return current.count <= limit;
    },
    /** 늘리지 않고 확인만 한다: 현재 창에서 이미 limit에 도달했으면 true. */
    exceeded(key: string) {
      const current = windows.get(key);
      return Boolean(
        current && now() - current.start < windowMs && current.count >= limit,
      );
    },
    size: () => windows.size,
  };
}
