import { FENCE_LANG, LANG_LABEL, MODE_LABEL } from './interviewConfig'

const RUBRIC_ORDER = {
  coding: ['problem_solving', 'code_quality', 'communication', 'ai_collaboration'],
  discussion: ['problem_framing', 'architecture_depth', 'tradeoffs_edge_cases', 'communication'],
  behavioral: ['story_structure_star', 'ownership_impact', 'reflection_growth', 'communication'],
}

const RUBRIC_LABEL = {
  problem_solving: 'Problem Solving',
  code_quality: 'Code Quality',
  communication: 'Communication',
  ai_collaboration: 'AI Collaboration',
  problem_framing: 'Problem Framing',
  architecture_depth: 'Architecture & Domain Depth',
  tradeoffs_edge_cases: 'Trade-offs & Edge Cases',
  story_structure_star: 'STAR Story Structure',
  ownership_impact: 'Ownership & Impact',
  reflection_growth: 'Reflection & Growth',
}

export function rubricLabelFor(key) {
  return (
    RUBRIC_LABEL[key] ||
    String(key)
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (char) => char.toUpperCase())
  )
}

export function getScoredRubric(rubric = {}, mode = 'coding') {
  const order = RUBRIC_ORDER[mode] ?? RUBRIC_ORDER.coding
  const keys = order.some((key) => rubric[key]) ? order : Object.keys(rubric)
  return keys
    .map((key) => ({ key, item: rubric[key] }))
    .filter(({ item }) => item && item.max > 0)
}

export function computeOverallPercent(scored) {
  if (!scored.length) return null
  return Math.round(
    (scored.reduce((sum, { item }) => sum + item.score / item.max, 0) / scored.length) * 100
  )
}

export function parseTimestampSeconds(ts) {
  if (typeof ts !== 'string') return null
  const parts = ts.trim().split(':').map((part) => Number(part))
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2]
  }
  return parts[0] * 60 + parts[1]
}

export function findClosestTurnIndex(transcript, timestamp) {
  if (!Array.isArray(transcript) || transcript.length === 0) return -1
  const target = parseTimestampSeconds(timestamp)
  if (target === null) return 0

  let bestIndex = 0
  let bestDiff = Infinity
  for (let i = 0; i < transcript.length; i += 1) {
    const turnSec = parseTimestampSeconds(transcript[i]?.ts)
    if (turnSec === null) continue
    const diff = Math.abs(turnSec - target)
    if (diff < bestDiff) {
      bestDiff = diff
      bestIndex = i
    }
  }
  return bestIndex
}

export function buildDebriefMarkdown({ title, debrief, mode = 'coding', role = null }) {
  const scored = getScoredRubric(debrief?.rubric ?? {}, mode)
  const overallPercent = computeOverallPercent(scored)
  const isDiscussion = mode === 'discussion'
  const isBehavioral = mode === 'behavioral'
  const isNonCoding = isDiscussion || isBehavioral
  const lines = [`# ${title || debrief?.problem?.title || 'Interview Debrief'}`, '']

  const meta = []
  meta.push(`- **Interview type:** ${MODE_LABEL[mode] ?? MODE_LABEL.coding}`)
  if (role?.title) {
    meta.push(`- **Target role:** ${role.title}${role.company ? ` (${role.company})` : ''}`)
  }
  if (debrief?.problem?.difficulty) {
    meta.push(`- **Difficulty:** ${debrief.problem.difficulty}`)
  }
  if (!isNonCoding && debrief?.language) {
    meta.push(`- **Language:** ${LANG_LABEL[debrief.language] || debrief.language}`)
  }
  if (overallPercent !== null) {
    meta.push(`- **Overall score:** ${overallPercent}%`)
  }
  lines.push(...meta, '')

  if (debrief?.executive_summary) {
    lines.push('## Executive Summary', '', debrief.executive_summary.trim(), '')
  }

  if (scored.length > 0) {
    lines.push('## Rubric Breakdown', '')
    for (const { key, item } of scored) {
      const pct = Math.round((item.score / item.max) * 100)
      lines.push(`### ${rubricLabelFor(key)} — ${item.score.toFixed(1)} / ${item.max} (${pct}%)`)
      if (item.summary) lines.push('', item.summary.trim())
      lines.push('')
    }
  }

  const keyMoments = Array.isArray(debrief?.key_moments) ? debrief.key_moments : []
  if (keyMoments.length > 0) {
    lines.push('## Key Moments', '')
    for (const m of keyMoments) {
      lines.push(`- **[${m.timestamp || '00:00'}] ${m.headline || 'Moment'}**`)
      if (m.note) lines.push(`  ${m.note.trim()}`)
      if (m.code_diff) {
        lines.push('', '```diff', m.code_diff.trimEnd(), '```')
      }
    }
    lines.push('')
  }

  const studyPlan = Array.isArray(debrief?.study_plan) ? debrief.study_plan : []
  if (studyPlan.length > 0) {
    lines.push('## Recommended Study Plan', '')
    studyPlan.forEach((item, idx) => {
      lines.push(`${idx + 1}. **${item.title}** — ${item.detail}`)
    })
    lines.push('')
  }

  const finalCode = typeof debrief?.final_code === 'string' ? debrief.final_code : ''
  lines.push(
    isBehavioral ? '## Story Notes' : isDiscussion ? '## Design Notes' : '## Submitted Code',
    ''
  )
  if (finalCode.trim()) {
    if (isNonCoding) {
      lines.push(finalCode.trimEnd(), '')
    } else {
      const fence = FENCE_LANG[debrief?.language] || ''
      lines.push(`\`\`\`${fence}`, finalCode.trimEnd(), '```', '')
    }
  } else {
    lines.push(
      isBehavioral
        ? '_No story notes were saved for this session._'
        : isDiscussion
          ? '_No design notes were saved for this session._'
          : '_No submitted code was saved for this session._',
      ''
    )
  }

  const whiteboardSummary =
    isDiscussion && typeof debrief?.whiteboard?.summary === 'string'
      ? debrief.whiteboard.summary.trim()
      : ''
  if (whiteboardSummary) {
    lines.push('## Architecture Whiteboard Summary', '', whiteboardSummary, '')
  }

  const transcript = Array.isArray(debrief?.transcript) ? debrief.transcript : []
  lines.push('## Session Transcript', '')
  if (transcript.length > 0) {
    for (const turn of transcript) {
      const speaker = turn.role === 'interviewer' ? 'Interviewer' : 'You'
      const ts = turn.ts || '00:00'
      lines.push(`### ${speaker} (${ts})`, '', (turn.text || '').trim(), '')
    }
  } else {
    lines.push('_No transcript was recorded for this session._', '')
  }

  const copilotLog = Array.isArray(debrief?.copilot_log) ? debrief.copilot_log : []
  if (!isNonCoding || copilotLog.length > 0) {
    lines.push('## AI Assistant', '')
    if (copilotLog.length > 0) {
      for (const entry of copilotLog) {
        const ts = entry.ts || '00:00'
        const copiedTag = entry.snippet_copied ? ' — Copied snippet' : ''
        lines.push(`### Prompt (${ts})${copiedTag}`, '', (entry.prompt || '').trim(), '')
        if (entry.response) {
          lines.push('#### AI Assistant', '', entry.response.trim(), '')
        }
      }
    } else {
      lines.push('_No AI Assistant prompts were sent during this session._', '')
    }
  }

  const refSolution = debrief?.reference_solution
  // Curated reference solutions exist only for coding/discussion; never export
  // one for behavioral even if a stale payload still carries it.
  if (!isBehavioral && refSolution && typeof refSolution === 'object') {
    const guide = typeof refSolution.guide_markdown === 'string' ? refSolution.guide_markdown.trim() : ''
    const summary = typeof refSolution.summary === 'string' ? refSolution.summary.trim() : ''
    const edgeCases = typeof refSolution.edge_cases === 'string' ? refSolution.edge_cases.trim() : ''
    const codeMap = refSolution.code && typeof refSolution.code === 'object' ? refSolution.code : {}

    if (isDiscussion) {
      if (summary || guide) {
        lines.push('## Model Architecture', '')
        if (summary) lines.push(summary, '')
        if (guide) lines.push(guide, '')
      }
    } else {
      const preferredLang =
        debrief?.language && typeof codeMap[debrief.language] === 'string'
          ? debrief.language
          : ['python', 'javascript', 'cpp'].find((lang) => typeof codeMap[lang] === 'string') || ''
      const refCode = preferredLang ? codeMap[preferredLang].trimEnd() : ''

      if (summary || guide || refCode || refSolution.time_complexity || refSolution.space_complexity) {
        lines.push('## Reference Solution', '')
        const complexityMeta = []
        if (refSolution.time_complexity) {
          complexityMeta.push(`- **Time complexity:** ${refSolution.time_complexity}`)
        }
        if (refSolution.space_complexity) {
          complexityMeta.push(`- **Space complexity:** ${refSolution.space_complexity}`)
        }
        if (complexityMeta.length > 0) {
          lines.push(...complexityMeta, '')
        }
        if (summary) lines.push(summary, '')
        if (refCode) {
          const fence = FENCE_LANG[preferredLang] || preferredLang
          const langLabel = LANG_LABEL[preferredLang] || preferredLang
          lines.push(`### Optimal Implementation (${langLabel})`, '', `\`\`\`${fence}`, refCode, '```', '')
        }
        if (edgeCases) {
          lines.push(`**Key edge cases:** ${edgeCases}`, '')
        }
        if (guide) lines.push(guide, '')
      }
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}
