export const RESUME_SECTION_META = {
  summary: { key: 'summary', label: 'Summary' },
  skills: { key: 'skills', label: 'Skills' },
  experience: { key: 'experience', label: 'Experience' },
  projects: { key: 'projects', label: 'Projects' },
  education: { key: 'education', label: 'Education' },
  certifications: { key: 'certifications', label: 'Certifications' },
}

export const PDF_TEMPLATES = [
  {
    id: 'classic',
    name: 'Classic ATS',
    description: 'Single-column, traditional parser-friendly layout',
    defaultSectionOrder: ['summary', 'education', 'experience', 'projects', 'skills', 'certifications'],
  },
  {
    id: 'technical',
    name: 'Technical',
    description: 'Skills-forward layout for engineering roles',
    defaultSectionOrder: ['summary', 'skills', 'experience', 'projects', 'education', 'certifications'],
  },
  {
    id: 'clean_modern',
    name: 'Clean Modern',
    description: 'Balanced hierarchy with subtle section dividers',
    defaultSectionOrder: ['summary', 'experience', 'projects', 'skills', 'education', 'certifications'],
  },
]

export const STARTER_ROLE_TEMPLATES = [
  {
    id: 'software_engineer',
    label: 'Software Engineer Intern',
    summary:
      'Computer Science undergraduate experienced in building full-stack web applications, REST APIs, and automated test suites.',
    skills: ['Python', 'JavaScript', 'React', 'FastAPI', 'SQL', 'Git', 'Docker'],
    education: [
      {
        institution: 'Your University Name',
        degree: 'B.Tech',
        field: 'Computer Science',
        start_date: '2022',
        end_date: '2026',
        cgpa: '8.5',
      },
    ],
    experience: [
      {
        title: 'Software Engineering Intern',
        company: 'Tech Project / Organization',
        start_date: 'May 2025',
        end_date: 'Aug 2025',
        description:
          '- Built REST API endpoints reducing p95 response latency by 30%.\n- Wrote automated unit and integration tests covering 90%+ of core flows.',
      },
    ],
  },
  {
    id: 'data_analyst',
    label: 'Data & ML Analyst',
    summary:
      'Analytical student skilled in Python, SQL, statistical modeling, and building reproducible data dashboards for business decisions.',
    skills: ['Python', 'SQL', 'Pandas', 'Scikit-learn', 'Power BI', 'Statistics', 'Git'],
    education: [
      {
        institution: 'Your University Name',
        degree: 'B.Sc',
        field: 'Data Science',
        start_date: '2022',
        end_date: '2026',
        cgpa: '8.7',
      },
    ],
    experience: [
      {
        title: 'Data Analytics Intern',
        company: 'Analytics Lab / Organization',
        start_date: 'May 2025',
        end_date: 'Aug 2025',
        description:
          '- Cleaned and analyzed 250k+ rows of product telemetry using SQL and Python.\n- Built executive KPI dashboards cutting weekly reporting time by 40%.',
      },
    ],
  },
  {
    id: 'product_analyst',
    label: 'Product & Business Analyst',
    summary:
      'Product-minded graduate combining user research, funnel analytics, and cross-functional execution to ship measurable improvements.',
    skills: ['SQL', 'Excel', 'Product Analytics', 'Figma', 'A/B Testing', 'Communication'],
    education: [
      {
        institution: 'Your University Name',
        degree: 'BBA',
        field: 'Business Analytics',
        start_date: '2022',
        end_date: '2026',
        cgpa: '8.4',
      },
    ],
    experience: [
      {
        title: 'Product Intern',
        company: 'Digital Product Team',
        start_date: 'May 2025',
        end_date: 'Aug 2025',
        description:
          '- Conducted 15+ user interviews and prioritized onboarding fixes increasing activation by 18%.\n- Defined sprint acceptance criteria and tracked weekly retention cohorts.',
      },
    ],
  },
]

export function isStarterTemplateSummary(value) {
  const trimmed = String(value || '').trim()
  if (!trimmed) return false
  return STARTER_ROLE_TEMPLATES.some((tpl) => tpl.summary.trim() === trimmed)
}

export function getSuggestionTarget(suggestionText) {
  const lower = String(suggestionText || '').toLowerCase()
  if (lower.includes('skill') || lower.includes('keyword')) {
    return { anchor: '#skills', actionLabel: 'Edit Skills' }
  }
  if (lower.includes('education') || lower.includes('degree') || lower.includes('graduation')) {
    return { anchor: '#education', actionLabel: 'Edit Education' }
  }
  if (
    lower.includes('experience') ||
    lower.includes('work history') ||
    lower.includes('bullet') ||
    lower.includes('quantify') ||
    lower.includes('metric') ||
    lower.includes('employment date') ||
    lower.includes('project')
  ) {
    return { anchor: '#experience', actionLabel: 'Edit Experience' }
  }
  if (lower.includes('summary') || lower.includes('overview')) {
    return { anchor: '#resume-summary', actionLabel: 'Edit Summary' }
  }
  if (
    lower.includes('email') ||
    lower.includes('phone') ||
    lower.includes('location') ||
    lower.includes('linkedin') ||
    lower.includes('github') ||
    lower.includes('contact')
  ) {
    return { anchor: '#personal', actionLabel: 'Edit Contact' }
  }
  return { anchor: '#experience', actionLabel: 'Edit Profile' }
}
