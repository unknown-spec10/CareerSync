import { useNavigate, useSearchParams } from 'react-router-dom'
import Lobby from '../components/Lobby'
import useLiveInterview from '../hooks/useLiveInterview'

export default function InterviewPage() {
  const navigate = useNavigate()
  // The job→interview bridge ("Practice for this role" on a job page)
  // arrives as ?job=<id>; the backend turns it into a job-aware problem
  // suggestion. Anything unparseable is ignored — the lobby still works.
  const [searchParams] = useSearchParams()
  const jobParam = Number(searchParams.get('job'))
  const jobId = Number.isInteger(jobParam) && jobParam > 0 ? jobParam : null
  const iv = useLiveInterview()
  return (
    <Lobby
      iv={iv}
      jobId={jobId}
      onJoin={(sessionId) => navigate(`/dashboard/interview/${sessionId}`)}
    />
  )
}
