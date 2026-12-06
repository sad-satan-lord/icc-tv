# Use Apify's pre-built Playwright image with Chromium and Node 22
FROM apify/actor-node-playwright-chrome:22

# Set working directory
WORKDIR /home/apify/apify-server

# Copy package files
COPY --chown=myuser:myuser package.json ./
COPY --chown=myuser:myuser src ./src

# Install dependencies
RUN npm install

# Run the main script
CMD ["node", "src/main.js"]
