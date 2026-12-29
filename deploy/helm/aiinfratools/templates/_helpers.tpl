{{- define "ait.labels" -}}
app.kubernetes.io/part-of: aiinfratools
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/instance: {{ .Release.Name }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{- define "ait.image" -}}
{{- $root := index . 0 -}}{{- $name := index . 1 -}}
{{- printf "%s/%s:%s" $root.Values.image.registry $name ($root.Values.image.tag | default $root.Chart.AppVersion | toString) -}}
{{- end }}

{{- /* a bare name comes from image.registry; a full reference (with a /) is used as given */ -}}
{{- define "ait.grafanaImage" -}}
{{- $i := .Values.grafana.image -}}
{{- if contains "/" $i -}}{{- $i -}}{{- else -}}{{- printf "%s/%s" .Values.image.registry $i -}}{{- end -}}
{{- end }}

{{- define "ait.site" -}}
{{- $s := .Values.site | default "local" -}}
{{- if not (regexMatch "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" $s) -}}{{- fail "site: letters, digits, . _ - (up to 64)" -}}{{- end -}}
{{- $s -}}
{{- end }}

{{- define "ait.tokenSecret" -}}{{ .Values.tokens.existingSecret | default "fleetops-tokens" }}{{- end }}

{{- define "ait.storageClass" -}}
{{- if .Values.fleetops.persistence.storageClass -}}{{ .Values.fleetops.persistence.storageClass }}
{{- else if eq .Values.platform "eks" -}}aiinfratools-gp3
{{- end -}}
{{- end }}

{{- define "ait.serviceAnnotations" -}}
{{- if and (eq .Values.expose.type "LoadBalancer") .Values.expose.internal }}
{{- if eq .Values.platform "gke" }}
networking.gke.io/load-balancer-type: Internal
{{- else if eq .Values.platform "eks" }}
service.beta.kubernetes.io/aws-load-balancer-scheme: internal
{{- else if eq .Values.platform "aks" }}
service.beta.kubernetes.io/azure-load-balancer-internal: "true"
{{- end }}
{{- end }}
{{- with .Values.expose.annotations }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{- define "ait.podSecurity" -}}
runAsNonRoot: true
seccompProfile: { type: RuntimeDefault }
{{- end }}

{{- define "ait.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end }}
