import { useNavigate } from 'react-router-dom'
import Lobby from '../components/Lobby'
import useLiveInterview from '../hooks/useLiveInterview'

export default function InterviewPage() {
  const navigate = useNavigate()
  const iv = useLiveInterview()
  return (
    <Lobby
      iv={iv}
      onJoin={(sessionId) => navigate(`/dashboard/interview/${sessionId}`)}
    />
  )
}
