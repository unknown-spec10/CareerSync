import { useNavigate, useSearchParams } from 'react-router-dom'
import Lobby from '../components/Lobby'
import useLiveInterview from '../hooks/useLiveInterview'

const VALID_MODES = new Set(['coding', 'discussion'])
const VALID_LANGS = new Set(['python', 'javascript', 'cpp'])

export default function InterviewPage() {
  const navigate = useNavigate()
  // The job→interview bridge ("Practice for this role" on a job page) arrives
  // as ?job=<id>; debrief retries arrive with ?problem=<slug>&mode=&lang= plus
  // optional ?job=<id> or ?role=<title>. Invalid values are ignored safely.
  const [searchParams] = useSearchParams()
  const jobParam = Number(searchParams.get('job'))
  const jobId = Number.isInteger(jobParam) && jobParam > 0 ? jobParam : null

  const rawRole = (searchParams.get('role') || '').trim().slice(0, 80)
  const initialRoleTitle = jobId ? '' : rawRole

  const rawMode = (searchParams.get('mode') || '').trim().toLowerCase()
  const initialMode = VALID_MODES.has(rawMode) ? rawMode : null

  const rawProblem = (searchParams.get('problem') || '').trim().slice(0, 128)
  const initialProblemSlug = rawProblem || null

  const rawLang = (searchParams.get('lang') || '').trim().toLowerCase()
  const initialLanguage = VALID_LANGS.has(rawLang) ? rawLang : null

  const iv = useLiveInterview()
  return (
    <Lobby
      iv={iv}
      jobId={jobId}
      initialRoleTitle={initialRoleTitle}
      initialMode={initialMode}
      initialProblemSlug={initialProblemSlug}
      initialLanguage={initialLanguage}
      onJoin={(sessionId) => navigate(`/dashboard/interview/${sessionId}`)}
    />
  )
}
