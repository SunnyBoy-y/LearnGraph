import { useQuery } from '@tanstack/react-query'
import { fetchDeploymentProfile } from '@/api/deployment'
import type { DeploymentProfile } from '@/api/deployment'

export function isWindowsDesktop(profile:DeploymentProfile|undefined) {
  return profile?.native_runtime==='windows'||profile?.native_project_directories===true
}

/** Any native single-user desktop package, including platforms without the Windows-only capabilities. */
export function isDesktopApp(profile:DeploymentProfile|undefined) {
  return isWindowsDesktop(profile)||profile?.native_runtime==='macos'
}

export function useDesktopDeployment() {
  return useQuery({queryKey:['deployment-profile'],queryFn:fetchDeploymentProfile,staleTime:Infinity})
}

export function useCanLogOut() {
  const deployment = useDesktopDeployment()
  return import.meta.env.MODE !== 'desktop' && !deployment.isPending && !isDesktopApp(deployment.data)
}
