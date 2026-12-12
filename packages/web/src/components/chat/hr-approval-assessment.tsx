import { useQuery } from "@tanstack/react-query"
import { hrApi } from "@/lib/api-hr"
import { ManagementAssessmentDetails } from "./management-assessment-details"

export function HrApprovalAssessment({ changeRequestId }: { changeRequestId: string }) {
  const { data } = useQuery({
    queryKey: ["org", "change-request", changeRequestId],
    queryFn: () => hrApi.getChangeRequest(changeRequestId),
    retry: false,
  })
  if (!data?.hrCritique && !data?.hrAssessment) return null
  return (
    <div className="mt-2 space-y-1">
      {data.hrCritique ? <p className="whitespace-pre-wrap text-xs">{data.hrCritique}</p> : null}
      {data.hrAssessment ? <ManagementAssessmentDetails assessment={data.hrAssessment} /> : null}
    </div>
  )
}
