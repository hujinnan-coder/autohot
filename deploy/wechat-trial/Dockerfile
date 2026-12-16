# Use the cached 'base' target of the site's Dockerfile. No site code or configuration.
FROM autohot-wx-base:20261217
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv && rm -rf /var/lib/apt/lists/*
COPY upstream/requirements.txt /tmp/requirements.txt
# No PDF or document export jobs in the listing trial.
RUN python3 -m venv /venv && sed -E '/^(pymupdf|pdf2docx|markitdown|docx2pdf)==/d' /tmp/requirements.txt > /tmp/trial.txt && \
    /venv/bin/pip install --disable-pip-version-check --only-binary=:all: --no-cache-dir -i https://mirrors.aliyun.com/pypi/simple/ -r /tmp/trial.txt
COPY --chown=node:node upstream/ ./
# No external version queries at startup. Require TLS verification for the list request.
RUN sed -i '/^try:/,/^#API/{ /^#API/!d; }' core/base.py && printf '\nLATEST_VERSION = VERSION\n' >> core/base.py && \
    sed -i 's/verify=False/verify=True/g' core/wx/model/*.py && \
    cp config.example.yaml config.yaml && chown node:node /app config.yaml
# Use standard Chromium settings for the official WeChat login page.
RUN sed -i 's/PlaywrightController()/PlaywrightController(apply_anti_crawler=False)/g' driver/wx.py && \
    sed -i '/--disable-blink-features=/d; s/new_context(\*\*context_options)/new_context()/' driver/playwright_driver.py
ENV CHROME_EXECUTABLE_PATH=/usr/bin/chromium HEADLESS=true PYTHONDONTWRITEBYTECODE=1 TZ=Asia/Shanghai
USER node
ENTRYPOINT ["/venv/bin/python","main.py","-job","False","-init","True"]
