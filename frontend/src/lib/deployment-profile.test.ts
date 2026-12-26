import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import {afterEach,describe,expect,it,vi} from 'vitest'
import type {DeploymentProfile} from '@/api/deployment'
import {isNativeDesktop, isWindowsDesktop, useCanLogOut} from './deployment-profile'

afterEach(() => {
  delete window.__LEARNGRAPH_DESKTOP__
  vi.unstubAllEnvs()
})

const profile:DeploymentProfile={deployment_profile:'personal_desktop',single_user:false,registration_enabled:true,demo_login_enabled:false,sandbox_enabled:true}
describe('native deployment capability',()=>{
  it.each(['marker', 'build'])('hides logout using the native %s boundary even with a web profile', boundary => {
    if (boundary === 'marker') window.__LEARNGRAPH_DESKTOP__ = true
    else vi.stubEnv('MODE', 'desktop')
    const client = new QueryClient()
    client.setQueryData(['deployment-profile'], profile)
    const { result } = renderHook(() => useCanLogOut(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    })
    expect(result.current).toBe(false)
  })
  it('keeps logout available for a Docker personal profile', () => {
    const client = new QueryClient()
    client.setQueryData(['deployment-profile'], { ...profile, single_user: true })
    const { result } = renderHook(() => useCanLogOut(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
    })
    expect(result.current).toBe(true)
  })
  it('does not treat a Docker personal profile as a native executable',()=>{
    expect(isNativeDesktop(profile)).toBe(false)
    expect(isWindowsDesktop(profile)).toBe(false)
  })
  it('recognizes capabilities only supplied by the native launcher',()=>{
    expect(isNativeDesktop({...profile,native_runtime:'windows'})).toBe(true)
    expect(isNativeDesktop({...profile,native_project_directories:true})).toBe(true)
    expect(isWindowsDesktop({...profile,native_project_directories:true})).toBe(false)
  })
  it('treats macOS as a native desktop app without Windows-only capabilities',()=>{
    expect(isNativeDesktop({...profile,native_runtime:'macos'})).toBe(true)
    expect(isWindowsDesktop({...profile,native_runtime:'macos'})).toBe(false)
  })
})
