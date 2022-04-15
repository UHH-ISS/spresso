FROM node:6-alpine

ADD . /app

WORKDIR /app

RUN npm install

EXPOSE 9996

CMD [ "node", "app.js" ]