FROM ortussolutions/commandbox:jdk21

# The application webroot within the mounted /app volume. This is baked into the finalized
# startup script during the build, so changing it requires a rebuild (docker compose build).
ENV APP_DIR=/app/wwwroot

# Which server.json to bake in. The baseline uses "server.json" (no server-level
# datasources, like bennadel.com). The C1 control (docker-compose.server-dsn.yaml) uses
# "server-dsn.json", which imports a SERVER-LEVEL datasource ("repro_server") via CFConfig.
ARG SERVER_JSON=server.json

# Copy the server.json so that CommandBox can pre-install the Adobe ColdFusion engine
# during the Docker build. This uses the FINALIZE_STARTUP flag to generate an authoritative
# startup script, which means CommandBox doesn't have to re-download the ColdFusion engine
# or re-evaluate the server configuration on every container start. (Same as bennadel.com.)
# --
# CAUTION: The CFConfig file is deliberately NOT named ".cfconfig.json" because CommandBox
# auto-imports a file by that name from the webroot, which would leak the server-level
# datasource into the baseline image.
COPY ./${SERVER_JSON} /app/wwwroot/server.json
COPY ./cfconfig-server-dsn.json /app/wwwroot/cfconfig-server-dsn.json
RUN export FINALIZE_STARTUP=true && \
	$BUILD_DIR/run.sh && \
	unset FINALIZE_STARTUP

# ColdFusion 2025 Update 14 added an outbound network policy that blocks loop-back
# requests. Must come AFTER the engine install (above), which writes the default file.
# (Same as bennadel.com; only matters for loop-back / scheduler experiments.)
COPY ./security-settings.json $LIB_DIR/serverHome/WEB-INF/cfusion/lib/security-settings.json
