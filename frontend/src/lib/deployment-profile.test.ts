import {describe,expect,it} from 'vitest'
import type {DeploymentProfile} from '@/api/deployment'
import {isDesktopApp, isWindowsDesktop} from './deployment-profile'

const profile:DeploymentProfile={deployment_profile:'personal_desktop',single_user:false,registration_enabled:true,demo_login_enabled:false,sandbox_enabled:true}
describe('native deployment capability',()=>{
  it('does not treat a Docker personal profile as a Windows executable',()=>{
    expect(isWindowsDesktop(profile)).toBe(false)
  })
  it('recognizes capabilities only supplied by the native launcher',()=>{
    expect(isWindowsDesktop({...profile,native_runtime:'windows'})).toBe(true)
    expect(isWindowsDesktop({...profile,native_project_directories:true})).toBe(true)
  })
  it('treats macOS as a native desktop app without Windows-only capabilities',()=>{
    expect(isWindowsDesktop({...profile,native_runtime:'macos'})).toBe(false)
    expect(isDesktopApp({...profile,native_runtime:'macos'})).toBe(true)
  })
})
