import React, { useState, useEffect } from 'react'

// Cooldown countdown shared by the header refresh button and the bypass modal.
export const CooldownTimer = React.memo(({ expiresAt, onCooldownEnd, className }) => {
  const [timeLeft, setTimeLeft] = useState('')

  useEffect(() => {
    if (!expiresAt) {
      setTimeLeft('')
      return undefined
    }

    const calculateTimeLeft = () => {
      const difference = +new Date(expiresAt) - +new Date()
      if (difference <= 0) {
        setTimeLeft('')
        if (onCooldownEnd) {
          onCooldownEnd()
        }
        return
      }

      const hours = Math.floor(difference / (1000 * 60 * 60))
      const minutes = Math.floor((difference / 1000 / 60) % 60)
      const seconds = Math.floor((difference / 1000) % 60)

      setTimeLeft(
        `${hours}h ${minutes.toString().padStart(2, '0')}m ${seconds.toString().padStart(2, '0')}s`
      )
    }

    calculateTimeLeft()
    const interval = setInterval(calculateTimeLeft, 1000)
    return () => clearInterval(interval)
  }, [expiresAt, onCooldownEnd])

  if (!timeLeft) return <span className={className}>calculating...</span>

  return (
    <span className={className}>
      {timeLeft}
    </span>
  )
})
CooldownTimer.displayName = 'CooldownTimer'
