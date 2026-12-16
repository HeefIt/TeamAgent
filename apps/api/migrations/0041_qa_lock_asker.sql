-- agent 没有 users 的写权限。只允许按问题锁定提问人，行锁随结算事务一起释放。
CREATE FUNCTION public.qa_lock_asker(p_question_id uuid, p_remaining_ms integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '0'
AS $$
DECLARE
  active boolean;
BEGIN
  PERFORM set_config('lock_timeout', greatest(1, least(p_remaining_ms, 300000))::text, true);
  SELECT u.status = 'active' INTO active
    FROM public.qa_questions q JOIN public.users u ON u.id = q.user_id
    WHERE q.id = p_question_id FOR SHARE OF u;
  RETURN coalesce(active, false);
EXCEPTION WHEN lock_not_available THEN
  -- 函数退出后 PostgreSQL 恢复调用者的 lock_timeout，结算仍可写入超时结果。
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.qa_lock_asker(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qa_lock_asker(uuid, integer) TO teamhub_agent;
