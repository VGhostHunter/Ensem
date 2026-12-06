import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type IncubationProtocolStage = 'brainstorming' | 'writing-plans';
export interface SuperpowersGuidance {
  stage: IncubationProtocolStage;
  source: 'local-skill' | 'builtin';
  skillPath?: string;
  text: string;
  installHint?: string;
}

export const SUPERPOWERS_INSTALL_HINT =
  'npx skills add obra/superpowers --skill brainstorming --skill writing-plans -g';
const CONTROL_PLANE_NOTICE =
  '编排器控制面约束（高于技能正文）：仅采用上述设计/拆解方法论，禁止自行写文件、执行 git commit、拉起子 agent 或绕过审批门禁，严格按下方 JSON Schema 输出。';
const BUILTIN: Record<IncubationProtocolStage, string> = {
  brainstorming:
    '阶段一（brainstorming）：基于用户目标与已确认决策比较关键架构权衡；若面向已有仓库，须在只读沙箱中核实真实代码与数据结构（禁臆测）；输出结构清晰、范围可控的 Markdown 设计文档（designSpec），仅把必须由用户拍板的问题放入 questionsForUser。',
  'writing-plans':
    '阶段二（writing-plans）：遵循 DRY / YAGNI / TDD，将已批准设计拆解为按顺序可独立验证的小步实施计划（implementationPlan），明确目标文件、关联测试、验收标准与边界约束；输出前自检跨子任务共享文件路径、导出符号名与测试路径前后一致。',
};

const wrap = (source: 'local-skill' | 'builtin', body: string) =>
  `<incubation_methodology source="${source}">\n${body}\n</incubation_methodology>\n\n${CONTROL_PLANE_NOTICE}`;

export function loadSuperpowersGuidance(
  stage: IncubationProtocolStage,
  opts?: { skillsDir?: string; maxChars?: number },
): SuperpowersGuidance {
  const skillPath = join(opts?.skillsDir ?? join(homedir(), '.agents', 'skills'), stage, 'SKILL.md');
  const maxChars = Math.max(80, opts?.maxChars ?? 6_000);
  try {
    const body = readFileSync(skillPath, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    if (body) {
      const bounded = body.length > maxChars ? `${body.slice(0, maxChars)}\n...[truncated]` : body;
      return { stage, source: 'local-skill', skillPath, text: wrap('local-skill', bounded) };
    }
  } catch {}
  return { stage, source: 'builtin', installHint: SUPERPOWERS_INSTALL_HINT, text: wrap('builtin', BUILTIN[stage]) };
}
