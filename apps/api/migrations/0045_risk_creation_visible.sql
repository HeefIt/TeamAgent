-- agent 保存分析时复用普通成员的事项读权，仅允许核对创建人或其当前组长。
CREATE FUNCTION public.risk_creation_visible(p_risk_id uuid, p_reader_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.audit_events e
    JOIN public.users u ON u.id = e.actor_id
    LEFT JOIN public.groups g ON g.id = u.group_id
    WHERE e.object_type = 'risk_item' AND e.object_id = p_risk_id AND e.action = 'risk.create'
      AND (u.id = p_reader_id OR g.leader_id = p_reader_id)
  );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.risk_creation_visible(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.risk_creation_visible(uuid, uuid) TO teamhub_app, teamhub_agent;
