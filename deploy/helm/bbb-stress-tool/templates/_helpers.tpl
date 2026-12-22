{{- define "bbb-stress.name" -}}{{ .Release.Name | trunc 50 | trimSuffix "-" }}{{- end -}}
{{- define "bbb-stress.labels" -}}
app.kubernetes.io/name: bbb-stress-controller
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}
{{- define "bbb-stress.selector" -}}
app.kubernetes.io/name: bbb-stress-controller
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
{{- define "bbb-stress.defaults" -}}
{{- $url := default (printf "http://%s.%s.svc:%v" (include "bbb-stress.name" .) .Release.Namespace .Values.service.port) .Values.publicUrl -}}
{{- $backend := dict "type" "kubernetes" "namespace" .Release.Namespace "image" .Values.image.bot "imagePullPolicy" .Values.image.pullPolicy "imagePullSecrets" .Values.image.pullSecrets "nodeSelector" .Values.bots.nodeSelector "tolerations" .Values.bots.tolerations "runAsUser" .Values.bots.runAsUser -}}
{{- dict "publicUrl" $url "backend" $backend | toJson -}}
{{- end -}}
{{- define "bbb-stress.secret" -}}{{ default (include "bbb-stress.name" .) .Values.existingSecret }}{{- end -}}
