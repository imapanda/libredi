{{/* Every name starts with the release, so that two releases can share a namespace. */}}
{{- define "libredi.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* The labels that select every pod of the release. */}}
{{- define "libredi.instanceLabels" -}}
app.kubernetes.io/name: libredi
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* The labels that select the pods of one service: dict "root" $ "name" "api". */}}
{{- define "libredi.selectorLabels" -}}
{{ include "libredi.instanceLabels" .root }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{/* The labels of an object: dict "root" $ "name" "api". */}}
{{- define "libredi.labels" -}}
{{ include "libredi.selectorLabels" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version }}
{{- end -}}

{{/* An image of ours, by digest: dict "root" $ "name" "api". */}}
{{- define "libredi.image" -}}
{{- $digest := index .root.Values.image.digests .name -}}
{{- if not $digest -}}
{{- fail (printf "image.digests.%s is empty: infra/helm/image-digests.sh <version> prints the digests of a version" .name) -}}
{{- end -}}
{{- printf "%s/libredi-%s@%s" .root.Values.image.registry .name $digest -}}
{{- end -}}

{{/* A variable from a key of existingSecret: dict "root" $ "name" "KEY" "optional" true. */}}
{{- define "libredi.secretEnv" -}}
- name: {{ .name }}
  valueFrom:
    secretKeyRef:
      name: {{ .root.Values.existingSecret }}
      key: {{ .name }}
      {{- if .optional }}
      optional: true
      {{- end }}
{{- end -}}

{{/* The variables of a map such as api.env, as strings. */}}
{{- define "libredi.extraEnv" -}}
{{- range $name, $value := . }}
- name: {{ $name }}
  value: {{ $value | toString | quote }}
{{- end }}
{{- end -}}

{{/*
The URL of the database for a role whose password is a key of existingSecret: dict "root" $
"role" "libredi_api_login" "password" "LIBREDI_API_DB_PASSWORD". Kubernetes puts the password in
place of $(...), from the variable declared before it. Passwords are made of characters that a URL
takes as they are (packages/db/src/logins.ts refuses the others).
*/}}
{{- define "libredi.databaseEnv" -}}
{{- $db := .root.Values.database -}}
{{ include "libredi.secretEnv" (dict "root" .root "name" .password) }}
- name: LIBREDI_DATABASE_URL
  value: "postgres://{{ .role }}:$({{ .password }})@{{ include "libredi.databaseAddress" .root }}/{{ $db.name }}?sslmode={{ $db.sslMode }}{{ if $db.ca.configMap }}&sslrootcert=/etc/libredi/database/ca.crt{{ end }}"
{{- end -}}

{{/* host:port, an IPv6 address in brackets. */}}
{{- define "libredi.databaseAddress" -}}
{{- $host := .Values.database.host -}}
{{- if contains ":" $host -}}
{{- printf "[%s]:%v" $host .Values.database.port -}}
{{- else -}}
{{- printf "%s:%v" $host .Values.database.port -}}
{{- end -}}
{{- end -}}

{{- define "libredi.databaseMounts" -}}
{{- if .Values.database.ca.configMap }}
- name: database-ca
  mountPath: /etc/libredi/database
  readOnly: true
{{- end }}
{{- end -}}

{{- define "libredi.databaseVolumes" -}}
{{- if .Values.database.ca.configMap }}
- name: database-ca
  configMap:
    name: {{ .Values.database.ca.configMap }}
    items:
      - key: {{ .Values.database.ca.key }}
        path: ca.crt
{{- end }}
{{- end -}}

{{- define "libredi.archiveClaim" -}}
{{- default (printf "%s-archive" (include "libredi.fullname" .)) .Values.archive.existingClaim -}}
{{- end -}}

{{/* A folder in memory: dict "name" "tmp" "size" "64Mi". It counts in the memory of the container. */}}
{{- define "libredi.memoryVolume" -}}
- name: {{ .name }}
  emptyDir:
    medium: Memory
    sizeLimit: {{ .size }}
{{- end -}}

{{/* How every container runs, as in compose.yaml: nothing to gain, nothing to write on. */}}
{{- define "libredi.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{/* What every pod has: dict "root" $ "user" 1000, "fsGroup" when it mounts a volume. */}}
{{- define "libredi.podSpec" -}}
{{- $values := .root.Values -}}
# The services never call the Kubernetes API, and the variables that Kubernetes adds for each
# Service (LIBREDI_API_PORT...) would read as settings of theirs.
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  runAsNonRoot: true
  runAsUser: {{ .user }}
  runAsGroup: {{ .user }}
  {{- if .fsGroup }}
  fsGroup: {{ .fsGroup }}
  # An archive has one file per object: its owner is set once, not at every start.
  fsGroupChangePolicy: OnRootMismatch
  {{- end }}
  seccompProfile:
    type: RuntimeDefault
  {{- with .sysctls }}
  sysctls:
    {{- toYaml . | nindent 4 }}
  {{- end }}
{{- with $values.image.pullSecrets }}
imagePullSecrets:
  {{- range . }}
  - name: {{ . }}
  {{- end }}
{{- end }}
{{- with $values.priorityClassName }}
priorityClassName: {{ . }}
{{- end }}
{{- with $values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/*
The Deployment of a service, and its disruption budget. dict:
  root, name, user        and fsGroup, sysctls (libredi.podSpec)
  image                   default: the image of the service
  env, mounts, volumes    YAML lists, as text
  config                  what the pod reads at start and must restart for, as text
  port
  readiness               the path that says it can work, /readyz by default; /healthz says it is alive
  probeCommand            run in the container in place of asking it from the machine, for every probe
  single                  one replica only, stopped before the next one starts
  database                it has a login: `maintenance` stops it, and its pods are replaced one by one
  linger                  seconds it goes on serving once it is told to stop, 5 by default
  settle                  seconds a new pod must be ready before the next one is replaced; with a
                          login, no less than linger + 20: the pod before has closed its connections
*/}}
{{- define "libredi.deployment" -}}
{{- $values := index .root.Values (default .name .values) -}}
{{- $autoscaling := default dict $values.autoscaling -}}
{{- $linger := int (default 5 .linger) -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "libredi.fullname" .root }}-{{ .name }}
  labels:
    {{- include "libredi.labels" . | nindent 4 }}
spec:
  {{- if .single }}
  replicas: 1
  strategy:
    type: Recreate
  {{- else }}
  {{- if and .database .root.Values.maintenance }}
  replicas: 0
  {{- else if not $autoscaling.enabled }}
  replicas: {{ $values.replicas }}
  {{- end }}
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  {{- end }}
  {{- with .settle }}
  minReadySeconds: {{ . }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "libredi.selectorLabels" . | nindent 6 }}
  template:
    metadata:
      # Not the version of the chart: a pod restarts only when something of its own changes.
      labels:
        {{- include "libredi.selectorLabels" . | nindent 8 }}
      {{- with .config }}
      annotations:
        checksum/config: {{ sha256sum . }}
      {{- end }}
    spec:
      {{- include "libredi.podSpec" . | nindent 6 }}
      # The time of preStop below, then the 20 s of compose.yaml, more than a service takes to end
      # what it has in hand, or hand it back, and close.
      terminationGracePeriodSeconds: {{ add $linger 20 }}
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              {{- include "libredi.selectorLabels" . | nindent 14 }}
      containers:
        - name: {{ .name }}
          image: {{ if .image }}{{ .image }}{{ else }}{{ include "libredi.image" (dict "root" .root "name" .name) }}{{ end }}
          securityContext:
            {{- include "libredi.containerSecurity" . | nindent 12 }}
          {{- with .env }}
          env:
            {{- . | nindent 12 }}
          {{- end }}
          ports:
            - name: http
              containerPort: {{ default 8080 .port }}
            {{- with .extraPorts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
            {{- if and .metrics .root.Values.metrics.enabled }}
            - name: metrics
              containerPort: 9464
            {{- end }}
          startupProbe:
            {{- include "libredi.probe" (dict "path" "/healthz" "command" .probeCommand) | nindent 12 }}
            periodSeconds: 2
            timeoutSeconds: 3
            # Longer than the 5 minutes a service waits for its database, and then says why it ends.
            failureThreshold: 165
          readinessProbe:
            {{- include "libredi.probe" (dict "path" (default "/readyz" .readiness) "command" .probeCommand) | nindent 12 }}
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 3
          # Slower than the health check of compose.yaml: Kubernetes restarts what fails it, and a
          # service that is only busy must not be.
          livenessProbe:
            {{- include "libredi.probe" (dict "path" "/healthz" "command" .probeCommand) | nindent 12 }}
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 6
          lifecycle:
            preStop:
              # It still answers until its callers have forgotten it.
              sleep:
                seconds: {{ $linger }}
          resources:
            {{- toYaml $values.resources | nindent 12 }}
          {{- with .mounts }}
          volumeMounts:
            {{- . | nindent 12 }}
          {{- end }}
      {{- with .volumes }}
      volumes:
        {{- . | nindent 8 }}
      {{- end }}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ include "libredi.fullname" .root }}-{{ .name }}
  labels:
    {{- include "libredi.labels" . | nindent 4 }}
spec:
  # One at a time, and one replica alone can still be moved: a budget must not block a drain.
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      {{- include "libredi.selectorLabels" . | nindent 6 }}
{{- end -}}

{{- define "libredi.probe" -}}
{{- if .command -}}
exec:
  command: {{ toJson .command }}
{{- else -}}
httpGet:
  path: {{ .path }}
  port: http
{{- end -}}
{{- end -}}

{{/* METRICS_PORT, when the metrics are on. */}}
{{- define "libredi.metricsEnv" -}}
{{- if .Values.metrics.enabled }}
- name: METRICS_PORT
  value: "9464"
{{- end }}
{{- end -}}

{{/*
The most pods of a service at once: an update adds one before it stops one, and the one it stops
still has its connections while the next is added. `settle` is longer than a pod takes to stop, so
that there is never a second one.
*/}}
{{- define "libredi.peakReplicas" -}}
{{- $autoscaling := default dict .autoscaling -}}
{{- add 2 (ternary $autoscaling.maxReplicas .replicas (default false $autoscaling.enabled)) -}}
{{- end -}}
