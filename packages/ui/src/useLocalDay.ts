import { useEffect, useState } from 'react'

function localMidnight() {
  return new Date().setHours(0, 0, 0, 0)
}

export function useLocalDay() {
  const [today, setToday] = useState(localMidnight)
  useEffect(() => {
    const next = new Date(today).setHours(24, 0, 0, 0)
    const timer = window.setTimeout(() => setToday(localMidnight()), next - Date.now())
    return () => window.clearTimeout(timer)
  }, [today])
  return today
}
