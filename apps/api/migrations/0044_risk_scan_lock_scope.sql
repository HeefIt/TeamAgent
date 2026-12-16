-- 保存候选和扫描状态期间，阻止范围状态变更；行锁在保存事务结束时释放。
CREATE FUNCTION public.risk_scan_lock_scope(p_scope_id uuid)
RETURNS text
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.status FROM public.scopes s WHERE s.id = p_scope_id FOR SHARE;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.risk_scan_lock_scope(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.risk_scan_lock_scope(uuid) TO teamhub_agent;
