// the mongo link is kept in config.env so it isnt on github
require("dotenv").config({ path: "./config.env" });
const express = require("express");
const cors = require("cors");
const path = require("path");
const { MongoClient, ObjectId } = require("mongodb"); // require loads a package from node modules, mongoclient and object id pulls two things out of mongodb package

const app = express();
const port = process.env.PORT || 3000; // render gives its own port, 3000 is for my laptop
const client = new MongoClient(process.env.MONGODB_URI);
let db;

// logger, prints every request so i can see them in the render logs
app.use(function (request, response, next) { // middleware is a function that runs on every request before it reaches a route
    console.log("Incoming " + request.method + " request for " + request.url);
    next();// here a message gets printed to the console for every request, then next() is called to continue to the next middleware or route
});

app.use(cors()); // lets github pages talk to this server since github.io and onrender.com are different sites
app.use(express.json()); // turns the json that gets sent into request.body, so in a post request.body.name would be "Ali"

// sends the lesson images, the second one only runs if the image wasnt found
app.use("/images", express.static(path.join(__dirname, "images"))); // /images/art.webp sends the art.webp file from my images folder
app.use("/images", function (request, response) { // e.g. /images/nope.png ends up here
    response.status(404).json({ error: "Image not found" });
});

// if something crashes inside a route this sends a 500 error back instead of the whole server dying
function serverError(response, err) {
    console.error(err);
    response.status(500).json({ error: err.message });
}

// the id in the url is text but mongo stores _id as an ObjectId, gives null if its not valid
function toObjectId(id) {
    return ObjectId.isValid(id) && String(new ObjectId(id)) === id ? new ObjectId(id) : null;
}


// sends back every lesson, the website calls this as soon as it opens
app.get("/lessons", async function (request, response) {
    try {
        response.json(await db.collection("lessons").find({}).toArray()); // find({}) with an empty filter means get everything
    } catch (err) { serverError(response, err); }
});

// gets one lesson by its mongo id e.g. /lessons/6ae9e14c4794190a0c63f7aa
app.get("/lessons/:_id", async function (request, response) {
    try {
        const _id = toObjectId(request.params._id); // whatever is in the :_id part of the url ends up in request.params._id
        if (!_id) return response.status(400).json({ error: "Invalid lesson id" }); // 400 means the request itself was wrong, like /lessons/abc

        const lesson = await db.collection("lessons").findOne({ _id });
        if (!lesson) return response.status(404).json({ error: "Lesson not found" });
        response.json(lesson);
    } catch (err) { serverError(response, err); }
});

// updates whatever fields are sent, e.g. { "availability": 3 } only changes the spaces
app.put("/lessons/:_id", async function (request, response) {
    try {
        const _id = toObjectId(request.params._id);
        if (!_id) return response.status(400).json({ error: "Invalid lesson id" });

        const updates = { ...request.body }; // the ... copies everything from the body into a new object
        delete updates._id; // the _id itself shouldnt be changed
        if (Object.keys(updates).length === 0) return response.status(400).json({ error: "Nothing to update" });

        const result = await db.collection("lessons").updateOne({ _id }, { $set: updates }); // $set only changes the fields sent, so sending { "price": 30 } leaves everything else alone
        if (result.matchedCount === 0) return response.status(404).json({ error: "Lesson not found" });
        response.json(result);
    } catch (err) { serverError(response, err); }
});

// puts every lesson back to 5 spaces, i use this from postman before a demo
app.post("/lessons/reset", async function (request, response) {
    try {
        await db.collection("lessons").updateMany({}, { $set: { availability: 5 } });
        response.json({ message: "Lesson availability reset" });
    } catch (err) { serverError(response, err); }
});


// checkout sends e.g. { name: "Ali", phone: "07123456789", lessonIds: [1, 1, 3], spaces: { 1: 2, 3: 1 } }
app.post("/orders", async function (request, response) {
    try {
        const { name, phone, lessonIds, spaces } = request.body;

        // checked here as well in case someone skips the website and uses postman
        if (typeof name !== "string" || !/^[A-Za-z]+$/.test(name) || // letters only, so "Ali" is fine but "Ali1" isnt
            typeof phone !== "string" || !/^\d{11}$/.test(phone) || // exactly 11 numbers like "07123456789"
            !Array.isArray(lessonIds) || lessonIds.length === 0 ||
            !spaces || typeof spaces !== "object" || Array.isArray(spaces)) {
            return response.status(400).json({ error: "Use a letters-only name, an 11-digit phone number, lesson IDs and lesson quantities" });
        }

        const counts = {};
        lessonIds.forEach(id => counts[id] = (counts[id] || 0) + 1); // [1, 1, 3] becomes { 1: 2, 3: 1 }
        const ids = Object.keys(counts);

        // spaces has to say the same thing as lessonIds
        const matches = ids.length === Object.keys(spaces).length &&
            ids.every(id => Number.isInteger(Number(id)) && Number(id) > 0 && spaces[id] === counts[id]); // e.g. lessonIds [1, 1] with spaces { 1: 5 } gets refused
        if (!matches) return response.status(400).json({ error: "Lesson quantities do not match the cart" });

        const lessons = db.collection("lessons");
        const done = []; // remembers which lessons ive already taken spaces off, in case i need to give them back
        for (const id of ids) {
            // $gte means it only finds the lesson if it has enough spaces, then $inc takes them off
            const result = await lessons.updateOne(
                { id: Number(id), availability: { $gte: counts[id] } },
                { $inc: { availability: -counts[id] } } // e.g. 5 spaces with 2 booked goes down to 3
            );

            if (result.modifiedCount === 0) {
                // not enough spaces, so give back the ones already taken and stop
                for (const doneId of done) {
                    await lessons.updateOne({ id: Number(doneId) }, { $inc: { availability: counts[doneId] } }); // e.g. maths was taken down to 3 but english is full, so maths goes back to 5
                }
                return response.status(409).json({ error: "Lesson " + id + " does not have enough spaces left" }); // 409 means conflict
            }
            done.push(id);
        }

        const order = { name, phone, lessonIds, spaces, createdAt: new Date().toISOString() };
        const saved = await db.collection("orders").insertOne(order); // this is the line that actually saves it in the orders collection
        console.log("Order saved:", saved.insertedId, order);
        response.status(201).json(order); // 201 means something new was created
    } catch (err) { serverError(response, err); }
});

// every order thats been placed, i mainly use this in postman to check orders saved
app.get("/orders", async function (request, response) {
    try {
        response.json(await db.collection("orders").find({}).toArray());
    } catch (err) { serverError(response, err); }
});

// one order by its id, works the same way as getting one lesson
app.get("/orders/:_id", async function (request, response) {
    try {
        const _id = toObjectId(request.params._id);
        if (!_id) return response.status(400).json({ error: "Invalid order id" });

        const order = await db.collection("orders").findOne({ _id });
        if (!order) return response.status(404).json({ error: "Order not found" });
        response.json(order);
    } catch (err) { serverError(response, err); }
});

// handy for clearing out test orders
app.delete("/orders/:_id", async function (request, response) {
    try {
        const _id = toObjectId(request.params._id);
        if (!_id) return response.status(400).json({ error: "Invalid order id" });

        const result = await db.collection("orders").deleteOne({ _id });
        if (result.deletedCount === 0) return response.status(404).json({ error: "Order not found" });
        response.json(result);
    } catch (err) { serverError(response, err); }
});


// connects to mongo first, theres no point taking requests without the database
async function startServer() {
    try {
        await client.connect();
        db = client.db("lesson_store"); // picks my database, the routes all use db from here on
        console.log("You successfully connected to MongoDB!");
        app.listen(port, () => console.log("App started on port " + port));
    } catch (err) {
        console.error("MongoDB connection failed:", err);
        process.exitCode = 1;
    }
}

startServer();
