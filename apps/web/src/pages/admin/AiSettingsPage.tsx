import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';

const highlightLimits = Array.from({ length: 10 }, (_, i) => i + 1);

const switches = [
  ['ai_enabled', 'AI 总开关'],
  ['ai_feature_daily_summary', '每日汇总'],
  ['ai_feature_weekly_summary', '每周汇总'],
  ['ai_feature_capability_mining', '能力和资产挖掘'],
  ['ai_feature_intake', '承接评估'],
  ['ai_feature_next_day', '下一步工作建议'],
  ['ai_feature_record_assist', 'AI 提醒员'],
  ['ai_feature_record_auto_link', '日报默认绑定'],
  ['ai_feature_qa', '问答'],
  ['ai_feature_risk_assist', '风险辅助'],
  ['ai_feature_alerts', 'AI 告警'],
] as const;

const qaFields = [
  ['qa_daily_token_quota', '问答每日额度（token）', '保存每日额度'],
  ['ai_price_input_per_m', '每百万输入 token 单价（USD）', '保存输入单价'],
  ['ai_price_output_per_m', '每百万输出 token 单价（USD）', '保存输出单价'],
] as const;

const riskAssistFields = [
  ['risk_scan_time', '每日风险扫描时间', '保存每日风险扫描时间'],
  [
    'risk_analysis_daily_limit',
    '每人每天风险分析次数',
    '保存每人每天风险分析次数',
  ],
  [
    'risk_assist_daily_token_quota',
    '风险辅助每日额度（token）',
    '保存风险辅助每日额度',
  ],
] as const;

const alertFields = [
  ['alert_due_workdays', '关键节点临近截止窗口（工作日）'],
  ['alert_dependency_workdays', '依赖逾期告警门槛（工作日）'],
  ['alert_escalation_l1_workdays', 'L1 升级等待（工作日）'],
  ['alert_escalation_l2_workdays', 'L2 升级等待（工作日）'],
  ['alert_daily_limit_per_user', '每人每天告警通知上限'],
] as const;

export function AiSettingsPage() {
  const trpc = useTRPC();
  const client = useQueryClient();
  const settings = useQuery(trpc.admin.aiSettings.get.queryOptions());
  const runtime = useQuery(trpc.admin.aiSettings.runtime.queryOptions());
  const totals = useQuery(trpc.recordAssist.totals.queryOptions());
  const save = useCommand(
    trpc.admin.aiSettings.set.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          client.invalidateQueries(trpc.admin.aiSettings.get.queryFilter()),
          client.invalidateQueries(trpc.aiSummary.pathFilter()),
          client.invalidateQueries(trpc.intake.pathFilter()),
          client.invalidateQueries(trpc.inventory.pathFilter()),
          client.invalidateQueries(trpc.quadrant.pathFilter()),
          client.invalidateQueries(trpc.suggestion.pathFilter()),
          client.invalidateQueries(trpc.riskAssist.pathFilter()),
          client.invalidateQueries(trpc.alert.pathFilter()),
        ]);
      },
    }),
  );
  const enabled = settings.data?.find(({ key }) => key === 'ai_enabled');
  const autoLinkTime = settings.data?.find(
    ({ key }) => key === 'record_auto_link_time',
  );
  const alertDelivery = settings.data?.find(
    ({ key }) => key === 'alert_delivery',
  );
  const [quota, inputPrice, outputPrice] = qaFields.map(
    ([key]) => settings.data?.find((row) => row.key === key)?.value,
  );
  const estimatedCost =
    quota && inputPrice && outputPrice
      ? (Number(quota) / 2_000_000) * (Number(inputPrice) + Number(outputPrice))
      : null;
  return (
    <>
      <PageHeader title="AI 设置" />
      <div className="settings-grid">
        <section className="card" aria-label="功能开关">
          <h2>功能开关</h2>
          {settings.isPending && <p role="status">正在读取 AI 设置</p>}
          {settings.error && (
            <p role="alert">{commandMessage(settings.error)}</p>
          )}
          {enabled?.value === 'false' && <p role="status">AI 已暂停</p>}
          <p>总开关关闭后停止生成新内容，已有内容仍可查看。</p>
          {switches.map(([key, label]) => {
            const setting = settings.data?.find((row) => row.key === key);
            if (!setting) return null;
            return (
              <label key={key} className="setting-toggle">
                <input
                  type="checkbox"
                  checked={setting.value === 'true'}
                  disabled={save.isPending || settings.isFetching}
                  onChange={(event) =>
                    void save.execute({
                      key,
                      version: setting.version,
                      value: String(event.currentTarget.checked),
                    })
                  }
                />
                {label}
              </label>
            );
          })}
          {(
            [
              ['daily_highlight_limit', '日汇总要点上限'],
              ['weekly_highlight_limit', '周汇总要点上限'],
            ] as const
          ).map(([key, label]) => {
            const setting = settings.data?.find((row) => row.key === key);
            return (
              setting && (
                <label key={key}>
                  {label}
                  <select
                    value={setting.value}
                    disabled={save.isPending || settings.isFetching}
                    onChange={(e) =>
                      void save.execute({
                        key,
                        version: setting.version,
                        value: e.currentTarget.value,
                      })
                    }
                  >
                    {highlightLimits.map((limit) => (
                      <option key={limit} value={limit}>
                        {limit}
                      </option>
                    ))}
                  </select>
                </label>
              )
            );
          })}
          {autoLinkTime && (
            <form
              className="actions"
              key={autoLinkTime.version}
              onSubmit={(event) => {
                event.preventDefault();
                const value = new FormData(event.currentTarget).get('time');
                if (typeof value === 'string')
                  void save.execute({
                    key: autoLinkTime.key,
                    version: autoLinkTime.version,
                    value,
                  });
              }}
            >
              <Field
                label="默认绑定时间"
                type="time"
                name="time"
                required
                defaultValue={autoLinkTime.value}
                disabled={save.isPending || settings.isFetching}
              />
              <button
                type="submit"
                disabled={save.isPending || settings.isFetching}
              >
                保存默认绑定时间
              </button>
            </form>
          )}
          <fieldset>
            <legend>问答额度与单价</legend>
            {qaFields.map(([key, label, saveLabel]) => {
              const setting = settings.data?.find((row) => row.key === key);
              if (!setting) return null;
              const isQuota = key === 'qa_daily_token_quota';
              return (
                <form
                  key={`${key}-${setting.version}`}
                  className="actions"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = new FormData(event.currentTarget).get(key);
                    if (typeof value === 'string')
                      void save.execute({
                        key,
                        value,
                        version: setting.version,
                      });
                  }}
                >
                  <Field
                    label={label}
                    name={key}
                    inputMode={isQuota ? 'numeric' : 'decimal'}
                    pattern={isQuota ? '[1-9][0-9]*' : '[0-9]+(\\.[0-9]{1,4})?'}
                    required={isQuota}
                    defaultValue={setting.value}
                    disabled={save.isPending || settings.isFetching}
                  />
                  {isQuota && estimatedCost !== null && (
                    <span>
                      约合{' '}
                      {estimatedCost.toLocaleString('zh-CN', {
                        maximumSignificantDigits: 15,
                        useGrouping: false,
                      })}{' '}
                      USD
                    </span>
                  )}
                  <button
                    type="submit"
                    disabled={save.isPending || settings.isFetching}
                  >
                    {saveLabel}
                  </button>
                </form>
              );
            })}
          </fieldset>
          <fieldset>
            <legend>风险辅助</legend>
            {riskAssistFields.map(([key, label, saveLabel]) => {
              const setting = settings.data?.find((row) => row.key === key);
              if (!setting) return null;
              const isTime = key === 'risk_scan_time';
              return (
                <form
                  key={`${key}-${setting.version}`}
                  className="actions"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = new FormData(event.currentTarget).get(key);
                    if (typeof value === 'string')
                      void save.execute({
                        key,
                        value,
                        version: setting.version,
                      });
                  }}
                >
                  <Field
                    label={label}
                    name={key}
                    type={isTime ? 'time' : 'text'}
                    inputMode={isTime ? undefined : 'numeric'}
                    pattern={isTime ? undefined : '[1-9][0-9]*'}
                    required
                    defaultValue={setting.value}
                    disabled={save.isPending || settings.isFetching}
                  />
                  <button
                    type="submit"
                    disabled={save.isPending || settings.isFetching}
                  >
                    {saveLabel}
                  </button>
                </form>
              );
            })}
          </fieldset>
          <fieldset>
            <legend>告警设置</legend>
            <p>AI 解释和从日报发现的告警需要同时打开「风险辅助」</p>
            {alertDelivery && (
              <label>
                告警发送方式
                <select
                  aria-label="告警发送方式"
                  value={alertDelivery.value}
                  disabled={save.isPending || settings.isFetching}
                  onChange={(event) =>
                    void save.execute({
                      key: alertDelivery.key,
                      version: alertDelivery.version,
                      value: event.currentTarget.value,
                    })
                  }
                >
                  <option value="trial">试运行（只通知根负责人）</option>
                  <option value="normal">正式（按等级通知）</option>
                </select>
              </label>
            )}
            {alertFields.map(([key, label]) => {
              const setting = settings.data?.find((row) => row.key === key);
              if (!setting) return null;
              return (
                <form
                  key={`${key}-${setting.version}`}
                  className="actions"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const value = new FormData(event.currentTarget).get(key);
                    if (typeof value === 'string')
                      void save.execute({
                        key,
                        value,
                        version: setting.version,
                      });
                  }}
                >
                  <Field
                    label={label}
                    name={key}
                    inputMode="numeric"
                    pattern="[1-9][0-9]*"
                    required
                    defaultValue={setting.value}
                    disabled={save.isPending || settings.isFetching}
                  />
                  <button
                    type="submit"
                    disabled={save.isPending || settings.isFetching}
                  >
                    保存{label}
                  </button>
                </form>
              );
            })}
          </fieldset>
          <CommandError command={save} />
          <button
            type="button"
            disabled={
              save.isPending ||
              settings.isFetching ||
              runtime.isFetching ||
              totals.isFetching
            }
            onClick={() =>
              void Promise.all([
                settings.refetch(),
                runtime.refetch(),
                totals.refetch(),
              ])
            }
          >
            刷新设置
          </button>
        </section>
        <section className="card" aria-label="AI 提醒员全团队统计">
          <h2>AI 提醒员全团队统计</h2>
          {totals.isPending && <p role="status">正在读取全团队统计</p>}
          {totals.error && <p role="alert">{commandMessage(totals.error)}</p>}
          {totals.data && (
            <dl>
              <dt>采纳</dt>
              <dd>{totals.data.accepted}</dd>
              <dt>关闭</dt>
              <dd>{totals.data.dismissed}</dd>
              <dt>默认绑定</dt>
              <dd>{totals.data.autoLinked}</dd>
            </dl>
          )}
        </section>
        <section className="card" aria-label="外部调用与真实数据护栏">
          <h2>外部调用与真实数据护栏</h2>
          {runtime.isPending && <p role="status">正在读取护栏状态</p>}
          {runtime.error && <p role="alert">{commandMessage(runtime.error)}</p>}
          {runtime.data && (
            <dl>
              <dt>外部调用</dt>
              <dd>
                {runtime.data.external.ok
                  ? '允许外部调用'
                  : runtime.data.external.reason === 'external_disabled'
                    ? '外部调用已关闭，部署配置未放行。'
                    : '禁止外部调用，此库需要部署配置放行真实数据。'}
              </dd>
              <dt>测试库标记</dt>
              <dd>
                {runtime.data.isTestDatabase
                  ? '已标记为测试库'
                  : '未标记为测试库'}
              </dd>
              <dt>导入记录</dt>
              <dd>
                {runtime.data.hasRealImportBatch
                  ? '有非虚构导入批次'
                  : '无非虚构导入批次'}
              </dd>
              <dt>真实数据外发授权</dt>
              <dd>
                {runtime.data.realDataAllowed
                  ? '部署配置已放行真实数据'
                  : '部署配置未放行真实数据'}
              </dd>
            </dl>
          )}
          <p>
            只有已标记的测试库且无非虚构导入批次时，才可免于真实数据外发授权。
          </p>
        </section>
      </div>
    </>
  );
}
