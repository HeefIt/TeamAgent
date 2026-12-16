import {getSystemMessageText} from '@earendil-works/pi-ai/utils/text';

import type {QaSkill} from './registry.js';

export const weeklyMeetingSkill: QaSkill = {
    id: 'weekly-meeting',
    version: 'weekly-meeting-v1',
    label: '项目周会提纲',
    description: '按项目和日期整理有日报引用的周会提纲',
    aliases: ['/weekly-meeting'],
    defaultQuestion: '请根据当前项目整理本周周会提纲',
    enabled: (env) => env.AI_QA_WEEKLY_MEETING_SKILL_ENABLED === 'true',
    tools: new Set(['scope', 'records']),
    systemPrompt(base: string): string {
        return getSystemMessageText({
            role: 'system',
            timestamp: 0,
            content: base,
            sections: {
                skills: `【项目周会提纲】/weekly-meeting 只整理提纲，不创建会议、任务或通知。遵守上面的问答、权限和引用规则。
优先使用问题指定的项目；没有指定时可用提问页面线索。需要按名称定位时，用 scope.list（kind=project）。项目不明确时，在 unknowns 中请提问人补充，不扩大查询范围。
用明确日期，或根据身份消息中的上海业务日期和周日为周首解析「本周」「上周」。日期不明确时请提问人补充。用 records.list 同时指定项目 scopeId、dateFrom、dateTo，只根据该范围返回的日报整理；翻页沿用同一过滤条件和返回的游标。
按「进展」「待讨论的阻碍或需协助事项」「下一步待确认」组织纯文本段落，每条事实引用本次返回的日报别名。区分记录已写明的事项和待确认建议，不推断人员表现、承诺或完成状态。查不到资料时返回 cannot_determine；未查全或资料不足时在 unknowns 说明，不用历史回答补齐，也不能把缺少记录说成没有进展。`,
            },
        });
    },
};
