FROM apify/actor-node-playwright-chrome:22

COPY --chown=myuser:myuser package.json ./
COPY --chown=myuser:myuser src ./src

CMD ["node", "src/main.js"]
