import { useQuery } from '@tanstack/react-query'
import { fetchDeploymentProfile } from '@/api/deployment'
import type { DeploymentProfile } from '@/api/deployment'
import { isNativeDesktopHost } from './native-desktop'

/** Any native single-user desktop package, including macOS. */
export function isNativeDesktop(profile:DeploymentProfile|undefined) {
  return profile?.native_runtime==='windows'||profile?.native_runtime==='macos'||profile?.native_project_directories===true
}

/** Windows-only desktop surfaces such as the bundled updater. */
export function isWindowsDesktop(profile:DeploymentProfile|undefined) {
  return profile?.native_runtime==='windows'
}

export function useDesktopDeployment() {
  return useQuery({queryKey:['deployment-profile'],queryFn:fetchDeploymentProfile,staleTime:Infinity})
}

export function useCanLogOut() {
  const deployment = useDesktopDeployment()
  return !isNativeDesktopHost() && !deployment.isPending && !isNativeDesktop(deployment.data)
}
