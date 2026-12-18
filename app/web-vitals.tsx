'use client'

import { useEffect } from 'react'
import { getCLS, getFCP, getFID, getLCP, getTTFB } from 'web-vitals'
import { canTransmitTelemetry, reportWebVitals, type Metric } from '@/lib/performance'

export function WebVitals() {
  useEffect(() => {
    let active = true

    const handleMetric = (metric: Metric) => {
      if (!active || !canTransmitTelemetry()) {
        return
      }
      reportWebVitals(metric)
    }

    // Track all Web Vitals while mounted and consented
    getCLS(handleMetric)
    getFCP(handleMetric)
    getFID(handleMetric)
    getLCP(handleMetric)
    getTTFB(handleMetric)

    return () => {
      active = false
    }
  }, [])

  return null
}
