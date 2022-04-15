FROM node:6-alpine

ADD . /app

WORKDIR /app

RUN npm install

EXPOSE 9997

CMD [ "node", "app.js" ]