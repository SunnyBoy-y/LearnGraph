import {describe,expect,it} from 'vitest'
import type {DeploymentProfile} from '@/api/deployment'
import {isNativeDesktop, isWindowsDesktop} from './deployment-profile'

const profile:DeploymentProfile={deployment_profile:'personal_desktop',single_user:false,registration_enabled:true,demo_login_enabled:false,sandbox_enabled:true}
describe('native deployment capability',()=>{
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
